const jwt = require("jsonwebtoken");
const { otherDB, invtDB } = require("../../../config/db/connection");
const moment = require("moment");
const { verifyToken, error_log, emit_notifications, emit_error_msg } = require("../../../helper/utils");
const helper = require("../../../helper/helper");
const XLSX = require("xlsx");


const makeKey = (a, b) =>
    `${String(a ?? "").trim().toUpperCase()}::${String(b ?? "").trim().toUpperCase()}`;

exports.jw_analysis = function (io, socket) {
    socket.on("jw_analysis", async (data) => {
        let reqId = null;
        try {
            const check = await verifyToken(`${socket.handshake.auth.token}`);

            const stmt = await otherDB.query(
                "INSERT INTO user_files_req (request_txt_label, req_code, user_id, req_date, msg_type, status, other_data, insert_date) VALUES ('JW Analysis', 'JW_ANALYSIS', :uid, :vendor, 'file', 'pending', :other, :insert_date)",
                {
                    replacements: {
                        uid: check.crn_id,
                        vendor: data.vendor,
                        other: JSON.stringify({}),
                        insert_date: moment().format("YYYY-MM-DD HH:mm:ss"),
                    },
                    type: otherDB.QueryTypes.INSERT,
                }
            );
            reqId = stmt[0];

            io.to(check.crn_id).emit("download_start_detail", {
                title: "JW Analysis",
                details: data.vendor,
                notificationId: data.notificationId,
                status: "pending",
                detailStatus: true,
                total: false,
                type: "file",
            });

            // 1. Fetch all active JW POs + order qty
            const jw_header_data = await invtDB.query(
                `SELECT 
                    jpr.jw_jw_transaction, 
                    p.product_key AS skucode,
                    jpr.jw_po_order_qty
                 FROM jw_purchase_req jpr
                 INNER JOIN products p ON jpr.jw_po_sku = p.product_key
                 WHERE jpr.jw_po_vendor_reg_id = :venid 
                   AND jpr.jw_po_status = 'A'
                 ORDER BY jpr.jw_po_full_date DESC`,
                {
                    replacements: { venid: data.vendor },
                    type: invtDB.QueryTypes.SELECT,
                }
            );

            if (jw_header_data.length === 0) {
                await otherDB.query("UPDATE user_files_req SET status = 'complete' WHERE ID = :id", {
                    replacements: { id: reqId },
                    type: otherDB.QueryTypes.UPDATE,
                });
                emit_notifications(io, socket, data.notificationId);
                return;
            }

            const jwIds = [...new Set(jw_header_data.map((row) => row.jw_jw_transaction))];

            // 2, 3, 4. Bulk fetch components, issue/consumption/SFG totals, and RM RTN (same conditions as /fetchTableAnly)
            const [allComponents, issueConsRows, returnRows] = await Promise.all([
                invtDB.query(
                    `SELECT 
                        jbr.jw_bom_po_trans,
                        jbr.jw_bom_sku,
                        jbr.jw_bom_qty,
                        jbr.jw_bom_rate,
                        c.component_key,
                        c.c_part_no,
                        c.c_name,
                        u.units_name
                     FROM jw_bom_recipe jbr
                     LEFT JOIN components c ON jbr.jw_bom_part = c.component_key
                     LEFT JOIN units u ON c.c_uom = u.units_id
                     WHERE jbr.jw_bom_po_trans IN (:jwIds)
                     ORDER BY jbr.jw_bom_po_trans, c.c_part_no ASC`,
                    {
                        replacements: { jwIds },
                        type: invtDB.QueryTypes.SELECT,
                    }
                ),
                invtDB.query(
                    `SELECT 
                        jw_transaction_id,
                        components_id,
                        COALESCE(SUM(CASE WHEN trans_type = 'JOBWORK' THEN qty + other_qty ELSE 0 END), 0) AS total_issued_rm,
                        COALESCE(SUM(CASE WHEN trans_type = 'SFG-CONSUMPTION' AND trans_mode = 'default' THEN qty + other_qty ELSE 0 END), 0) AS total_sfg_consump,
                        COALESCE(SUM(CASE WHEN trans_type = 'CONSUMPTION' AND trans_mode = 'default' THEN qty + other_qty ELSE 0 END), 0) AS total_consumption
                     FROM rm_location
                     WHERE jw_transaction_id IN (:jwIds)
                       AND trans_type IN ('JOBWORK', 'SFG-CONSUMPTION', 'CONSUMPTION')
                     GROUP BY jw_transaction_id, components_id`,
                    {
                        replacements: { jwIds },
                        type: invtDB.QueryTypes.SELECT,
                    }
                ),
                // Exact same RM RTN query logic as /fetchTableAnly
                invtDB.query(
                    `SELECT 
                        in_jw_transaction_id AS jw_transaction_id,
                        components_id,
                        COALESCE(SUM(qty + other_qty), 0) AS total_returned_rm
                     FROM rm_location
                     WHERE trans_type = 'TRANSFER'
                       AND in_jw_transaction_id IN (:jwIds)
                       AND trans_mode = 'return'
                     GROUP BY in_jw_transaction_id, components_id`,
                    {
                        replacements: { jwIds },
                        type: invtDB.QueryTypes.SELECT,
                    }
                ),
            ]);

            // Build normalized O(1) lookup maps
            const compMap = new Map();
            for (const comp of allComponents) {
                const key = makeKey(comp.jw_bom_po_trans, comp.jw_bom_sku);
                if (!compMap.has(key)) compMap.set(key, []);
                compMap.get(key).push(comp);
            }

            const issueConsMap = new Map();
            for (const row of issueConsRows) {
                const key = makeKey(row.jw_transaction_id, row.components_id);
                const prev = issueConsMap.get(key) || { issued: 0, sfgConsump: 0, consumption: 0 };
                issueConsMap.set(key, {
                    issued: prev.issued + (Number(row.total_issued_rm) || 0),
                    sfgConsump: prev.sfgConsump + (Number(row.total_sfg_consump) || 0),
                    consumption: prev.consumption + (Number(row.total_consumption) || 0),
                });
            }

            const returnMap = new Map();
            for (const row of returnRows) {
                const key = makeKey(row.jw_transaction_id, row.components_id);
                returnMap.set(key, (returnMap.get(key) || 0) + (Number(row.total_returned_rm) || 0));
            }

            // Assemble workbook in memory
            const wb = XLSX.utils.book_new();
            const usedSheetNames = new Set();
            const HEADER_ROW = [
                "SR. NO.", "Part Code", "Name", "UOM", "BOM Qty", "BOM RATE",
                "REQ QTY", "Issue Qty", "Short/Access", "SFG Consumption",
                "Consumption", "RM RTN", "Pending With JW",
                "Outward Value", "Consumption Value", "RM RTN Value",
            ];

            for (const jw of jw_header_data) {
                const comps = compMap.get(makeKey(jw.jw_jw_transaction, jw.skucode));
                if (!comps || comps.length === 0) continue;

                const jw_order_qty = Number(jw.jw_po_order_qty) || 0;
                const sheet_data = [HEADER_ROW];

                for (let j = 0; j < comps.length; j++) {
                    const comp = comps[j];
                    const lookupKey = makeKey(jw.jw_jw_transaction, comp.component_key);
                    const stats = issueConsMap.get(lookupKey) || { issued: 0, sfgConsump: 0, consumption: 0 };

                    const total_issued_rm = stats.issued;
                    const total_sfg_consump = stats.sfgConsump;
                    const total_consumption = stats.consumption;
                    const rm_return_qty = returnMap.get(lookupKey) || 0;

                    const bom_qty = Number(comp.jw_bom_qty) || 0;
                    const bom_rate = Number(comp.jw_bom_rate) || 0;

                    // Exact same formulas as /fetchTableAnly
                    const consump_qty = helper.number(
                        total_consumption > total_issued_rm - rm_return_qty
                            ? total_issued_rm - rm_return_qty
                            : total_consumption
                    );

                    const p_with_jw = helper
                        .number(total_issued_rm - (total_sfg_consump + rm_return_qty + consump_qty))
                        .toFixed(4);

                    const req_qty = helper.number(jw_order_qty * bom_qty).toFixed(4);
                    const pending_qty = helper.number(jw_order_qty * bom_qty - total_issued_rm).toFixed(4);

                    sheet_data.push([
                        j + 1,
                        comp.c_part_no,
                        comp.c_name,
                        comp.units_name,
                        helper.number(bom_qty).toFixed(4),
                        comp.jw_bom_rate,
                        req_qty,
                        total_issued_rm,
                        pending_qty,
                        total_sfg_consump,
                        consump_qty,
                        rm_return_qty,
                        p_with_jw,
                        helper.number(total_issued_rm * bom_rate),
                        helper.number(consump_qty * bom_rate),
                        helper.number(rm_return_qty * bom_rate),
                    ]);
                }

                const ws = XLSX.utils.aoa_to_sheet(sheet_data);

                let baseName = jw.jw_jw_transaction.replace(/[-/\\?*\[\]:]/g, "_").slice(0, 31);
                let sheet_name = baseName;
                let suffix = 1;
                while (usedSheetNames.has(sheet_name)) {
                    const tag = `_${suffix++}`;
                    sheet_name = baseName.slice(0, 31 - tag.length) + tag;
                }
                usedSheetNames.add(sheet_name);

                XLSX.utils.book_append_sheet(wb, ws, sheet_name);
            }

            if (wb.SheetNames.length === 0) {
                await otherDB.query("UPDATE user_files_req SET status = 'complete' WHERE ID = :id", {
                    replacements: { id: reqId },
                    type: otherDB.QueryTypes.UPDATE,
                });
                emit_notifications(io, socket, data.notificationId);
                return;
            }

            const filename = "JW_ANALYSIS" + helper.randomNumber(1000, 9999) + ".xlsx";
            const filePath = "./files/excel/" + filename;
            XLSX.writeFile(wb, filePath);

            await otherDB.query("UPDATE user_files_req SET status = 'complete', other_data = :other WHERE ID = :req_id", {
                replacements: {
                    req_id: reqId,
                    other: JSON.stringify({
                        fileName: filename,
                        fileUrl: filePath,
                        fileBuffer: Buffer.from(filePath, "base64"),
                    }),
                },
                type: otherDB.QueryTypes.UPDATE,
            });

            emit_notifications(io, socket, data.notificationId);
        } catch (err) {
            error_log({ stack: err.stack });
            if (reqId) {
                await otherDB.query("UPDATE user_files_req SET status = 'error' WHERE ID = :req_id", {
                    replacements: { req_id: reqId },
                    type: otherDB.QueryTypes.UPDATE,
                }).catch(() => {});
            }
            if (emit_error_msg) {
                emit_error_msg(io, socket, data?.notificationId, "Failed to generate JW Analysis");
            }
        }
    });
};