#!/usr/bin/env node
/*
 * ws-longconn-lab — WebSocket 长连接稳定性探针
 *
 * 一个零依赖思路、单文件的工具：既可当 server 也可当 client，
 * 用来诊断「一条空闲的 WebSocket 长连接会不会被中途异常掐断（close code 1006）」，
 * 并在多台机器上同时跑、横向对比是哪台机器 / 哪条网络路径有问题。
 *
 * 背景：飞书等 IM 的机器人依赖一条长期空闲的 WebSocket 长连接收事件。
 * 当这条连接被路由器 NAT / Wi-Fi AP / 中间设备回收时，会以 code=1006
 * （无 close 挥手帧的异常关闭）断开，导致消息延迟或丢失。本工具把这个
 * 现象从真实业务里剥离出来，做成可控、可复现、可对比的最小实验。
 *
 * 详见 README.md。
 */
const os = require('os');

// 依赖 ws；服务器上 `npm i` 后从 node_modules 解析。
// 兜底：若机器上装了 botmux，可直接复用它自带的 ws（免 npm i）。
let WS;
try { WS = require('ws'); }
catch (_) {
  try { WS = require('/opt/homebrew/lib/node_modules/botmux/node_modules/ws'); }
  catch (e) { console.error('缺少依赖 ws，请先运行: npm install'); process.exit(1); }
}

const ts = () => new Date().toISOString().slice(11, 19);
const mode = process.argv[2];

/* ===================== SERVER ===================== */
if (mode === 'server') {
  const port = Number(process.argv[3] || 9931);
  const pingSec = Number(process.argv[4] || 0); // 0 = 永远静默（最严苛）
  const wss = new WS.Server({ port });
  console.log(`${ts()} [server] 监听 :${port}  serverPing=${pingSec}s  host=${os.hostname()}`);
  wss.on('connection', (sock, req) => {
    const who = req.socket.remoteAddress + ':' + req.socket.remotePort;
    console.log(`${ts()} [server] + 连接 ${who}`);
    sock.on('close', (c) => console.log(`${ts()} [server] - 断开 ${who} code=${c}`));
    sock.on('error', (e) => console.log(`${ts()} [server] ! ${who} ${e.message}`));
    if (pingSec > 0) {
      const t = setInterval(() => { if (sock.readyState === WS.OPEN) sock.ping(); }, pingSec * 1000);
      sock.on('close', () => clearInterval(t));
    }
  });
  wss.on('error', (e) => { console.error(`${ts()} [server] 启动失败: ${e.message}`); process.exit(1); });
  return;
}

/* ===================== CLIENT ===================== */
if (mode === 'client') {
  const url = process.argv[3];
  const pingSec = Number(process.argv[4] || 0); // 0 = 不主动保活（最严苛）
  if (!url) { console.error('用法: node ws-lab.js client ws://host:9931 [clientPingSec]'); process.exit(1); }

  const t0 = Date.now();
  let drops = 0, connectAt = 0, attempts = 0;
  const lifetimes = [];
  const codeCounts = {};
  const hrs = () => (Date.now() - t0) / 3600000;

  const summary = (tag) => {
    const avg = lifetimes.length ? (lifetimes.reduce((a, b) => a + b, 0) / lifetimes.length).toFixed(0) : 'n/a';
    const dist = Object.keys(codeCounts).length
      ? Object.entries(codeCounts).sort((a, b) => b[1] - a[1]).map(([k, v]) => `${k}×${v}`).join(' ')
      : '无';
    console.log(`${ts()} [汇总${tag ? ' ' + tag : ''}] 运行 ${hrs().toFixed(2)}h | 断开 ${drops} 次 | 频率 ${(drops / Math.max(hrs(), 1e-9)).toFixed(2)}/h | 平均存活 ${avg}s | 关闭码 ${dist}`);
  };

  // 直连 IP 的 wss 场景：用 WSLAB_SNI 指定 SNI/证书校验用的域名，
  // WSLAB_INSECURE=1 跳过证书校验（诊断用，绕过 CDN 时常配合 IP 使用）。
  const wsOpts = {};
  if (process.env.WSLAB_SNI) {            // SNI + Host 都设成域名：TLS 证书匹配 + Nginx 按 server_name 正确路由
    wsOpts.servername = process.env.WSLAB_SNI;
    wsOpts.headers = { Host: process.env.WSLAB_SNI };
  }
  if (process.env.WSLAB_INSECURE === '1') wsOpts.rejectUnauthorized = false;

  function connect() {
    attempts++;
    const sock = new WS(url, wsOpts);
    let pingTimer;
    sock.on('open', () => {
      connectAt = Date.now();
      console.log(`${ts()} [client] 已连接 (第 ${attempts} 次) host=${os.hostname()}`);
      if (pingSec > 0) pingTimer = setInterval(() => { if (sock.readyState === WS.OPEN) sock.ping(); }, pingSec * 1000);
    });
    sock.on('pong', () => {});
    sock.on('close', (code) => {
      clearInterval(pingTimer);
      if (connectAt) { // 只统计「曾经成功 open 过」的连接，避免把重连失败误记成一次断开
        const life = (Date.now() - connectAt) / 1000;
        lifetimes.push(life); drops++; codeCounts[code] = (codeCounts[code] || 0) + 1;
        console.log(`${ts()} [client] ✗ 断开 code=${code} 存活 ${life.toFixed(0)}s (累计断开 ${drops})`);
        connectAt = 0;
      }
      setTimeout(connect, 2000); // 2 秒后重连
    });
    sock.on('error', (e) => console.log(`${ts()} [client] ! ${e.message}`));
  }

  console.log(`${ts()} [client] 连接 ${url}  clientPing=${pingSec}s  host=${os.hostname()}`);
  connect();
  setInterval(() => summary(), 5 * 60 * 1000); // 每 5 分钟汇总一次
  process.on('SIGINT', () => { summary('最终'); process.exit(0); });
  return;
}

console.error([
  'ws-longconn-lab — WebSocket 长连接稳定性探针',
  '',
  '用法:',
  '  server: node ws-lab.js server [port] [serverPingSec]',
  '  client: node ws-lab.js client ws://host:port [clientPingSec]',
  '',
  '示例:',
  '  node ws-lab.js server 9931 0',
  '  node ws-lab.js client ws://1.2.3.4:9931 0',
].join('\n'));
process.exit(1);
