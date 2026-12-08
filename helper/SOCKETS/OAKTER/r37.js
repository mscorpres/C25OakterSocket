const moment = require("moment");
const XLSX = require("xlsx");
const Validator = require("validatorjs");
const fs = require("fs");

const helper = require("../../../helper/helper");
const { otherDB, invtDB } = require("../../../config/db/connection");
const { htmlTemplate } = require("../../backendProcess/EmailTemplate/fileDownload");
const {
  verifyToken,
  error_log,
  emit_error_msg,
  getWeightedPurchaseRate,
} = require("../../../helper/utils");

const PO_BATCH_SIZE = 100;
const RATE_BATCH_CONCURRENCY = 25;

const chunkArray = (arr, size) => {
  const chunks = [];
  for (let i = 0; i < arr.length; i += size) {
    chunks.push(arr.slice(i, i + size));
  }
  return chunks;
};

const getDateRange = (fromDate, toDate) => {
  const dates = [];
  let cursor = moment(fromDate, "YYYY-MM-DD");
  const end = moment(toDate, "YYYY-MM-DD");
  while (cursor.isSameOrBefore(end, "day")) {
    dates.push(cursor.format("YYYY-MM-DD"));
    cursor = cursor.add(1, "days");
  }
  return dates;
};

const populateComponentRates = async (missingCompIds, dateList, compAvgRate) => {
  if (missingCompIds.length === 0 || dateList.length === 0) return;

  const rateMatrix = new Map();
  const jobs = [];

  for (const compId of missingCompIds) {
    rateMatrix.set(compId, new Array(dateList.length).fill(0));
    for (let i = 0; i < dateList.length; i++) {
      jobs.push({ compId, idx: i, dateStr: dateList[i] });
    }
  }

  for (const jobBatch of chunkArray(jobs, RATE_BATCH_CONCURRENCY)) {
    await Promise.all(
      jobBatch.map(async ({ compId, idx, dateStr }) => {
        const rate = await getWeightedPurchaseRate(compId, dateStr);
        rateMatrix.get(compId)[idx] = Number(rate) || 0;
      })
    );
  }

  for (const [compId, dailyRates] of rateMatrix.entries()) {
    const openingRate = dailyRates[0] ?? 0;
    const closingRate = dailyRates[dailyRates.length - 1] ?? 0;
    const avgRate = (
      dailyRates.reduce((sum, val) => sum + val, 0) / dailyRates.length
    ).toFixed(3);

    compAvgRate[compId] = {
      jw_bom_part: compId,
      avgInward: avgRate,
      avgOutward: avgRate,
      openingRate,
      closingRate,
    };
  }
};

exports.r37 = async (io, socket) => {
  socket.on("r37", async (data) => {
    try {
      const validator = new Validator(data, { date: "required" });
      if (validator.fails()) {
        return emit_error_msg(io, socket, "Please select date");
      }

      const dateMatches = data.date.match(/([0-9]{2})-([0-9]{2})-([0-9]{4})/g);
      if (!dateMatches || dateMatches.length < 2) {
        return emit_error_msg(io, socket, "Please select valid date");
      }

      const fromdate = moment(dateMatches[0], "DD-MM-YYYY").format("YYYY-MM-DD");
      const todate = moment(dateMatches[1], "DD-MM-YYYY").format("YYYY-MM-DD");

      if (
        fromdate === "Invalid date" ||
        todate === "Invalid date" ||
        moment(fromdate).isAfter(moment(todate))
      ) {
        return emit_error_msg(io, socket, "Please select valid date");
      }

      const fromStart = `${fromdate} 00:00:00`;
      const toNextDay = `${moment(todate, "YYYY-MM-DD").add(1, "days").format("YYYY-MM-DD")} 00:00:00`;
      const dateList = getDateRange(fromdate, todate);

      const token_res = await verifyToken(`${socket.handshake.auth.token}`);
      const user_id = token_res.crn_id;

      const fileName = `JW_INVENTORY-${user_id}${Math.floor(Math.random() * 9999)}.csv`;

      await otherDB.query(
        `INSERT INTO user_files_req
          (request_txt_label, req_code, user_id, req_date, msg_type, status, other_data, insert_date, reactNotificationId)
         VALUES
          ('JW Inventory', 'JW_INVENTORY', :uid, :req_date, 'file', 'pending', :other, :insert_date, :notificationId)`,
        {
          replacements: {
            uid: user_id,
            req_date: data.date,
            other: JSON.stringify({ fileName }),
            insert_date: moment().format("YYYY-MM-DD HH:mm:ss"),
            notificationId: data.notificationId ?? 0,
          },
          type: otherDB.QueryTypes.INSERT,
        }
      );

      io.to(user_id).emit("download_start_detail", {
        title: "JW Inventory",
        details: data.date,
        notificationId: data.notificationId ?? 0,
        status: "pending",
        detailStatus: true,
        type: "file",
      });

      // 1. Fetch all active JW POs across all vendors in one query
      const vendors = [
        "VEN0495", "VEN0168", "VEN0425", "VEN0111", "VEN0511",
        "VEN1862", "VEN0298", "VEN1857", "VEN0073", "VEN1918", "VEN1905",
      ];

      const allPOs = await invtDB.query(
        `SELECT
          jw_purchase_req.jw_jw_transaction,
          jw_purchase_req.jw_po_order_qty,
          ven_basic_detail.ven_register_id,
          ven_basic_detail.ven_name,
          products.p_name,
          products.p_sku
        FROM jw_purchase_req
        INNER JOIN ven_basic_detail
          ON jw_purchase_req.jw_po_vendor_reg_id = ven_basic_detail.ven_register_id
        LEFT JOIN products
          ON jw_purchase_req.jw_po_sku = products.product_key
        WHERE jw_purchase_req.jw_po_vendor_reg_id IN (:vendors)
          AND jw_purchase_req.jw_po_status = 'A'`,
        {
          replacements: { vendors },
          type: invtDB.QueryTypes.SELECT,
        }
      );

      const compAvgRate = {};
      const finalData = [];

      // 2. Process POs in batches
      for (const poBatch of chunkArray(allPOs, PO_BATCH_SIZE)) {
        const batchJwIds = poBatch.map((po) => po.jw_jw_transaction);

        // Fetch BOMs and all rm_location aggregates for the entire batch in 3 parallel queries
        const [bomRows, rmMainRows, rmReturnRows] = await Promise.all([
          invtDB.query(
            `SELECT
              jw_bom_recipe.jw_bom_po_trans,
              jw_bom_recipe.jw_bom_part,
              COALESCE(jw_bom_recipe.jw_bom_qty, 0) AS bom_qty,
              components.c_name,
              components.c_part_no,
              units.units_name
            FROM jw_bom_recipe
            LEFT JOIN components ON jw_bom_recipe.jw_bom_part = components.component_key
            LEFT JOIN units ON components.c_uom = units.units_id
            WHERE jw_bom_recipe.jw_bom_po_trans IN (:jwIds)
            GROUP BY jw_bom_recipe.jw_bom_po_trans, jw_bom_recipe.jw_bom_part
            ORDER BY components.c_part_no ASC`,
            {
              replacements: { jwIds: batchJwIds },
              type: invtDB.QueryTypes.SELECT,
            }
          ),

          invtDB.query(
            `SELECT
              jw_transaction_id,
              components_id,
              COALESCE(SUM(CASE WHEN trans_type = 'JOBWORK' AND insert_date >= :fromStart AND insert_date < :toNextDay THEN qty + other_qty ELSE 0 END), 0) AS total_issued_rm,
              COALESCE(SUM(CASE WHEN trans_type = 'SFG-CONSUMPTION' AND insert_date >= :fromStart AND insert_date < :toNextDay THEN qty + other_qty ELSE 0 END), 0) AS total_consumption,
              COALESCE(SUM(CASE WHEN trans_type = 'JOBWORK' THEN qty + other_qty ELSE 0 END), 0) AS total_issue_ever,

              COALESCE(SUM(CASE WHEN trans_type = 'SFG-CONSUMPTION' AND trans_mode = 'default' AND insert_date < :toNextDay THEN qty + other_qty ELSE 0 END), 0) AS close_sfg_consump,
              COALESCE(SUM(CASE WHEN trans_type = 'JOBWORK' AND insert_date < :toNextDay THEN qty + other_qty ELSE 0 END), 0) AS close_iss,
              COALESCE(SUM(CASE WHEN trans_type = 'CONSUMPTION' AND trans_mode = 'default' AND insert_date < :toNextDay THEN qty + other_qty ELSE 0 END), 0) AS close_consump,

              COALESCE(SUM(CASE WHEN trans_type = 'SFG-CONSUMPTION' AND trans_mode = 'default' AND insert_date < :fromStart THEN qty + other_qty ELSE 0 END), 0) AS open_sfg_consump,
              COALESCE(SUM(CASE WHEN trans_type = 'JOBWORK' AND insert_date < :fromStart THEN qty + other_qty ELSE 0 END), 0) AS open_iss,
              COALESCE(SUM(CASE WHEN trans_type = 'CONSUMPTION' AND trans_mode = 'default' AND insert_date < :fromStart THEN qty + other_qty ELSE 0 END), 0) AS open_consump
            FROM rm_location
            WHERE jw_transaction_id IN (:jwIds)
              AND trans_type IN ('JOBWORK', 'SFG-CONSUMPTION', 'CONSUMPTION')
            GROUP BY jw_transaction_id, components_id`,
            {
              replacements: { jwIds: batchJwIds, fromStart, toNextDay },
              type: invtDB.QueryTypes.SELECT,
            }
          ),

          invtDB.query(
            `SELECT
              in_jw_transaction_id AS jw_transaction_id,
              components_id,
              COALESCE(SUM(CASE WHEN trans_type = 'INWARD' AND insert_date >= :fromStart AND insert_date < :toNextDay THEN qty + other_qty ELSE 0 END), 0) AS total_returned_rm,
              COALESCE(SUM(CASE WHEN insert_date < :toNextDay THEN qty + other_qty ELSE 0 END), 0) AS close_ret,
              COALESCE(SUM(CASE WHEN insert_date < :fromStart THEN qty + other_qty ELSE 0 END), 0) AS open_ret
            FROM rm_location
            WHERE in_jw_transaction_id IN (:jwIds)
              AND trans_mode = 'return'
              AND trans_type IN ('INWARD', 'TRANSFER')
              AND insert_date < :toNextDay
            GROUP BY in_jw_transaction_id, components_id`,
            {
              replacements: { jwIds: batchJwIds, fromStart, toNextDay },
              type: invtDB.QueryTypes.SELECT,
            }
          ),
        ]);

        // Index batch results for O(1) lookup
        const bomByJw = new Map();
        const missingCompSet = new Set();

        for (const bom of bomRows) {
          if (!bomByJw.has(bom.jw_bom_po_trans)) {
            bomByJw.set(bom.jw_bom_po_trans, []);
          }
          bomByJw.get(bom.jw_bom_po_trans).push(bom);

          if (!compAvgRate[bom.jw_bom_part]) {
            missingCompSet.add(bom.jw_bom_part);
          }
        }

        const rmMainMap = new Map();
        for (const row of rmMainRows) {
          rmMainMap.set(`${row.jw_transaction_id}_${row.components_id}`, row);
        }

        const rmReturnMap = new Map();
        for (const row of rmReturnRows) {
          rmReturnMap.set(`${row.jw_transaction_id}_${row.components_id}`, row);
        }

        // Fetch rates only for uncached components in this batch
        await populateComponentRates([...missingCompSet], dateList, compAvgRate);

        // Assemble final rows in memory
        for (const po of poBatch) {
          const components = bomByJw.get(po.jw_jw_transaction) || [];

          for (const comp of components) {
            const key = `${po.jw_jw_transaction}_${comp.jw_bom_part}`;
            const main = rmMainMap.get(key) || {};
            const ret = rmReturnMap.get(key) || {};

            const total_issue_qty = Number(main.total_issued_rm) || 0;
            const total_consumption_value = Number(main.total_consumption) || 0;
            const total_issue_ever = Number(main.total_issue_ever) || 0;
            const total_rm_return_qty = Number(ret.total_returned_rm) || 0;

            const close_sfg_consump = Number(main.close_sfg_consump) || 0;
            const close_iss = Number(main.close_iss) || 0;
            const close_consump = Number(main.close_consump) || 0;
            const close_ret = Number(ret.close_ret) || 0;

            const open_sfg_consump = Number(main.open_sfg_consump) || 0;
            const open_iss = Number(main.open_iss) || 0;
            const open_consump = Number(main.open_consump) || 0;
            const open_ret = Number(ret.open_ret) || 0;

            const required_qty = Number(po.jw_po_order_qty) * Number(comp.bom_qty);
            const short_access_qty = helper.number(required_qty - total_issue_ever).toFixed(2);

            const close_effective_consump = helper.number(
              close_consump > close_iss - close_ret ? close_iss - close_ret : close_consump
            );
            const closing2 = Number(
              helper
                .number(close_iss - (close_sfg_consump + close_ret + close_effective_consump))
                .toFixed(2)
            );

            const open_effective_consump = helper.number(
              open_consump > open_iss - open_ret ? open_iss - open_ret : open_consump
            );
            const opening2 = Number(
              helper
                .number(open_iss - (open_sfg_consump + open_ret + open_effective_consump))
                .toFixed(2)
            );

            const consump_qty = helper.number(total_consumption_value);
            const inward = Number(helper.number(total_issue_qty).toFixed(2));
            const outward = Number(helper.number(consump_qty + total_rm_return_qty).toFixed(2));

            const rates = compAvgRate[comp.jw_bom_part] || {
              avgInward: 0,
              avgOutward: 0,
              openingRate: 0,
              closingRate: 0,
            };

            finalData.push({
              SKU: po.p_sku,
              JWId: po.jw_jw_transaction,
              VendorName: po.ven_name,
              COMPONENT: comp.c_name,
              PART: comp.c_part_no,
              UNIT: comp.units_name,
              VENDOR: po.ven_register_id,
              "Opening QTY": opening2,
              "Opening Rate": rates.openingRate,
              "Opening Value": opening2 * rates.openingRate,
              "Inward QTY": inward,
              "Inward Rate": rates.avgInward,
              "Inward Value": inward * rates.avgInward,
              "Outward QTY": outward,
              "Outward Rate": rates.avgOutward,
              "Outward Value": outward * rates.avgOutward,
              "Short/Access QTY": short_access_qty,
              "Closing QTY": closing2,
              "Closing Rate": rates.closingRate,
              "Closing Value": closing2 * rates.closingRate,
            });
          }
        }
      }

      // 3. Write CSV & finalize request
      const filePath = "./files/excel/";
      const wb = XLSX.utils.book_new();
      const ws = XLSX.utils.json_to_sheet(finalData);
      XLSX.utils.book_append_sheet(wb, ws, "Sheet1");
      XLSX.writeFile(wb, filePath + fileName);

      await otherDB.query(
        `UPDATE user_files_req
         SET status = 'complete', other_data = :other
         WHERE user_id = :uid AND req_code = 'JW_INVENTORY' AND req_date = :req_date`,
        {
          replacements: {
            uid: user_id,
            req_date: data.date,
            other: JSON.stringify({
              fileName,
              fileUrl: filePath + fileName,
              fileBuffer: Buffer.from(filePath + fileName, "base64"),
            }),
          },
          type: otherDB.QueryTypes.UPDATE,
        }
      );

      // 4. Send Email
      const user = await invtDB.query(
        "SELECT `Email_ID`, `user_name` FROM `admin_login` WHERE `CustID` = :CustID",
        {
          replacements: { CustID: user_id },
          type: invtDB.QueryTypes.SELECT,
        }
      );

      if (user.length > 0) {
        const attachment = [
          {
            filename: "JW Inventory.csv",
            content: fs.readFileSync(filePath + fileName),
          },
        ];

        helper.sendMail(
          user[0].Email_ID,
          "",
          `JW Inventory ${data.date} [File Ready for download] Ref:${helper.randomNumber(99999, 999999)}`,
          htmlTemplate(
            user[0].user_name,
            new Date(),
            "JW Inventory",
            `${process.env.SOCKET_API_URL}/${filePath}${fileName}`
          ),
          attachment
        );
      }
    } catch (err) {
      console.log(err);
      error_log({ stack: err.stack });
      return emit_error_msg(
        io,
        socket,
        "Something went wrong to generate report. Please try again later"
      );
    }
  });
};