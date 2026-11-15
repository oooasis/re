/**
 * iRingo WeatherKit (Rewrite) —— Quantumult X 版
 *
 * QX 没有 Surge/Loon 的 header 内部改写类型，改用 script-echo-response：
 * QX 不去连 Apple，由脚本带着原始请求头（含 Authorization: Bearer <JWT>）
 * 向 weatherkit.pages.dev 取回响应原样返回。
 *
 * 与上游 Rewrite 版行为一致：端点不可用时不回落 Apple。
 * 每次执行只发起一次 fetch；网络失败直接结束，不自动重试。
 * 完整背景见同目录 README.md。
 */

const ENDPOINT   = "https://weatherkit.pages.dev";
const ORIGIN_RE  = /^https?:\/\/weatherkit\.apple\.com(?=\/|$)/i;
const TIMEOUT_MS = 12000;   // 超时前给客户端一个干净的 504，避免脚本引擎超时报错

const REASON = { 200: "OK", 400: "Bad Request", 401: "Unauthorized", 403: "Forbidden",
                 404: "Not Found", 429: "Too Many Requests", 500: "Internal Server Error",
                 502: "Bad Gateway", 503: "Service Unavailable", 504: "Gateway Timeout" };

// 逐跳头（RFC 9110 §7.6.1）与长度/编码头在中继时必须剥掉；长度由 QX 按实际 body 重算
const HOP_HEADERS = ["connection", "keep-alive", "proxy-connection", "transfer-encoding", "te", "trailer", "upgrade", "proxy-authenticate", "proxy-authorization"];
const STRIP_REQ  = HOP_HEADERS.concat(["host", "content-length", "accept-encoding"]);
const STRIP_RESP = HOP_HEADERS.concat(["content-length", "content-encoding"]);

function pick(h, strip) {
  const keys = Object.keys(h);
  let blocked = strip;
  // Connection 可以声明额外的逐跳字段，不能仅删除 Connection 本身。
  for (const k of keys) {
    if (k.toLowerCase() === "connection") {
      blocked = blocked.concat(String(h[k]).toLowerCase().split(",").map(s => s.trim()));
    }
  }
  const o = {};
  for (const k of keys) if (blocked.indexOf(k.toLowerCase()) < 0) o[k] = h[k];
  return o;
}
function header(h, name) {
  for (const k of Object.keys(h)) if (k.toLowerCase() === name) return String(h[k]);
  return "";
}
function bytes(value) {
  if (value == null) return null;
  if (Object.prototype.toString.call(value) === "[object ArrayBuffer]") return value;
  // 常规 QX ArrayBuffer 不复制；仅视图需要裁出有效区间。
  if (ArrayBuffer.isView(value)) return value.buffer.slice(value.byteOffset, value.byteOffset + value.byteLength);
  throw new Error("INVALID_BODY_BYTES");
}
function status(code) { return "HTTP/1.1 " + code + " " + (REASON[code] || ""); }
function fail(code, why) {
  return { status: status(code), headers: { "Content-Type": "application/json", "Cache-Control": "no-store" }, body: '{"reason":"' + why + '"}' };
}

(function () {
  let finished = false;
  let timer;
  function finish(resp) {
    if (finished) return;
    finished = true;
    if (timer !== undefined) clearTimeout(timer);
    $done(resp);
  }
  function failed(reason, why) {
    if (finished) return;
    // 保留官方 reason.error；处理异常错误对象也不能阻断收尾。
    let msg = "unknown error";
    try { msg = String(reason && (reason.error || reason.message) || reason); } catch (_) {}
    try { console.log("[WeatherKit.qx] " + (why === "RELAY_FAILED" ? "fetch failed" : why) + ": " + msg); } catch (_) {}
    finish(fail(502, why));
  }

  try {
    const src = $request.url || "";
    if (!ORIGIN_RE.test(src)) return finish({});

    const req = {
      url: src.replace(ORIGIN_RE, ENDPOINT),
      method: $request.method || "GET",
      headers: pick($request.headers || {}, STRIP_REQ),
      // 保留默认自动重定向；一次 fetch 不保证只有一次 HTTP 请求。
      opts: { "auto-cookie": false, "redirection": true }
    };
    req.headers["Accept-Encoding"] = "identity";

    timer = setTimeout(function () {
      if (finished) return;
      // 不打印完整 URL，避免将坐标写入日志；守卫不取消底层请求。
      try { console.log("[WeatherKit.qx] timeout " + TIMEOUT_MS + "ms"); } catch (_) {}
      finish(fail(504, "RELAY_TIMEOUT"));
    }, TIMEOUT_MS);

    $task.fetch(req).then(
      function (r) {
        if (finished) return;
        try {
          const code = r && r.statusCode;
          if (!Number.isInteger(code) || code < 200 || code > 599) throw new Error("INVALID_STATUS");
          const headers = (r && r.headers) || {};
          const type = header(headers, "content-type").split(";")[0].trim().toLowerCase();
          const flatbuffer = type === "application/vnd.apple.flatbuffer";
          const bodyBytes = bytes(r.bodyBytes);
          const needsBody = req.method.toUpperCase() !== "HEAD" && code >= 200 && code < 300 && code !== 204 && code !== 205;
          if (flatbuffer && needsBody && (!bodyBytes || bodyBytes.byteLength === 0)) {
            return failed("successful binary response has no bytes", "RELAY_MISSING_BYTES");
          }
          const out = { status: status(code), headers: pick(headers, STRIP_RESP) };
          if (bodyBytes !== null) out.bodyBytes = bodyBytes;
          else if (r.body != null) out.body = r.body;
          finish(out);
        } catch (error) { failed(error, "RELAY_INVALID_RESPONSE"); }
      },
      function (reason) { failed(reason, "RELAY_FAILED"); }
    );
  } catch (error) { failed(error, "RELAY_FAILED"); }
})();
