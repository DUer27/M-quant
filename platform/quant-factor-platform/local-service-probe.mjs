// The local watchdog can read its narrow health endpoint without consuming a user login session.
export function isLocalServiceProbe(req,pathname) {
  return req.method==='GET'&&pathname==='/market-data-api/service/health'
    &&['127.0.0.1','::1','::ffff:127.0.0.1'].includes(req.socket?.remoteAddress);
}
