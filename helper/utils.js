const jwt = require("jsonwebtoken");
const fs = require("fs");

const { otherDB, invtDB } = require("./../config/db/connection");

const error_log = function ({ stack }) {
  try {
    fs.appendFile("./logs/error.log", `${stack}\n`, function (err) {
      if (err) {
        console.log(err);
      }
    });
  } catch (err) {
    // console.log(err);
  }
};

function verifyToken(token) {
  return new Promise((resolve, reject) => {
    if (!token) {
      return reject(new Error("No token provided"));
    }

    let cleanToken = token.startsWith("Bearer ")
      ? token.slice(7)
      : token;

    jwt.verify(cleanToken, process.env.TOKEN_SECRET, (err, decoded) => {
      if (err) {
        reject(err);
      } else {
        resolve(decoded);
      }
    });
  });
}

const emit_notifications = async function (io, socket, notificationId) {
  try {
    token_res = await verifyToken(`${socket.handshake.auth.token}`);
    let user_id = token_res.crn_id;
    let stmt = await otherDB.query("SELECT * FROM user_files_req WHERE user_id = :uid ORDER BY ID DESC", {
      replacements: { uid: user_id },
      type: otherDB.QueryTypes.SELECT,
    });
    if (stmt.length > 0) {
      if (notificationId) {
        let item = { ...stmt[0], notificationId: notificationId };
        stmt.unshift();
        stmt = [item, ...stmt];
        io.to(user_id).emit("socket_receive_notification", stmt);
      } else {
        socket.emit("notification", stmt);
      }
    }
  } catch (err) {
    error_log({ stack: err.stack });
  }
};

const emit_error_msg = async function (io, socket, msg) {
  try {
    const { crn_id } = await verifyToken(`${socket.handshake.auth.token}`);
    io.to(crn_id).emit("error_msg", msg);
  } catch (err) {
    error_log({ stack: err.stack });
  }
};

const download_start_detail = async function (io, socket, title, status, req) {
  try {
    const { crn_id } = await verifyToken(`${socket.handshake.auth.token}`);
    io.to(crn_id).emit("download_start_detail", {
      title: title,
      details: req.groupKey,
      notificationId: req.notificationId,
      status: status,
      detailStatus: true,
      type: "file",
    });
  } catch (error) {
    error_log({ stack: error.stack });
  }
};

// ─── Weighted rates — backend (C25) jaisa hi logic ──────────────────────
// RM : utils/newAvgRate.js  → running WAR, saari transactions se, opening 0, koi cutoff nahi
// FG : helper/newFGavgRate.js → running FG WAR, opening 0, koi cutoff nahi
// Purana logic (2025-04-01 se sirf INWARD ka average + tbl_average_rate opening,
// aur FG ke liye 2026-02-01 se + tbl_sku_average_rate) hata diya — backend se mismatch hota tha.

// Poora (bina round kiye) WAR — backend getMfgConsumptionComponent jaisa.
// rowId do to sirf us rm_location row tak (same second ki baad wali rows nahi).
const getExactWeightedPurchaseRate = async function (componentKey, date, rowId = null) {
  try {
    const { newWeightedAverageRate } = require("../utils/newAvgRate");
    // "YYYY-MM-DD" diya to helper khud us din ke 23:59:59 tak leta hai
    const rate = await newWeightedAverageRate(componentKey, date || null, date && rowId ? rowId : null);
    return Number.isFinite(rate) ? rate : 0;
  } catch (error) {
    error_log({ stack: error.stack });
    return 0;
  }
};

const getWeightedPurchaseRate = async function (componentKey, date, rowId = null) {
  const rate = await getExactWeightedPurchaseRate(componentKey, date, rowId);
  return rate ? rate.toFixed(2) : 0; // purane callers string (2 decimal) expect karte hain
};

const getWeightedPurchaseRateWithTime = async function (componentKey, date) {
  return getWeightedPurchaseRate(componentKey, date);
};

const getWeightedSKURate = async function (productKey, date) {
  try {
    const { lastFGWeightedAverageRate } = require("./newFGavgRate");
    const rate = await lastFGWeightedAverageRate(productKey, date || null);
    return Number.isFinite(rate) ? rate : 0;
  } catch (error) {
    console.error("Error fetching Weighted SKU Rate:", error);
    return 0;
  }
};

module.exports = {
  verifyToken,
  emit_notifications,
  error_log,
  emit_error_msg,
  download_start_detail,
  getWeightedPurchaseRate,
  getExactWeightedPurchaseRate,
  getWeightedPurchaseRateWithTime,
  getWeightedSKURate
};
