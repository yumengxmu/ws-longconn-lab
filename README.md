# ws-longconn-lab

**WebSocket 长连接稳定性探针** —— 单文件、可当 server 也可当 client，用来诊断「一条空闲的 WebSocket 长连接会不会被中途异常掐断」，并在多台机器上同时跑、横向对比是哪台机器 / 哪条网络路径有问题。

## 背景

飞书 / Lark 等 IM 的机器人，靠一条**长期空闲**的 WebSocket 长连接接收事件。当这条连接被**路由器 NAT、Wi-Fi AP 或运营商中间设备**回收时，会以 **close code `1006`**（没有正常 close 挥手帧的异常关闭）断开，表现为：消息时快时慢、偶尔不响应。

难点在于：用 `ping`（ICMP）测网络往往是 0% 丢包、看起来一切正常——因为 ICMP 测的是"那一刻可达"，测不出"一条长时间空闲的 TCP 长连接会不会被有状态设备掐掉"。

本工具把这个现象从真实业务里**剥离出来**，做成可控、可复现、可跨机对比的最小实验：

- 不依赖任何业务系统，不碰你的飞书 app / 机器人；
- 在几台机器上跑同一个 client，连同一个 server，比 **断开频率** 和 **连接平均存活时长**；
- 谁断得多、活得短，就是谁的网络 / 链路有问题。

## 原理

```
[client: Mac mini A] ──┐
[client: Mac mini B] ──┼──> [server: 公网 VPS]   连上后保持空闲，记录每次断开
[client: ...       ] ──┘
```

- **server**：接受连接后什么都不做（可选按固定间隔发 ping）。最忠实的场景是**永远静默**，最能逼出"空闲连接被回收"的问题。
- **client**：连上后保持空闲（可选按固定间隔发 ping 保活），记录每一次断开的 **close code + 这条连接活了多久**，并定时打印汇总：断开次数、频率（次/小时）、平均存活时长、关闭码分布。

> ⚠️ **server 建议放在公网主机**：这样连接会经过你本地的「路由器 NAT」，最贴近真实的长连接路径。
> 如果把 server 放在同一局域网的另一台机器，只能测到 **Wi-Fi / AP 这一层**，测不到 WAN 侧 NAT 的空闲回收。

## 环境要求

- Node.js >= 18
- server 端需要安装依赖（`npm install`）；client 端同理，或在已装 botmux 的机器上可自动复用其自带的 `ws`（见脚本兜底逻辑）。

## 安装

```bash
git clone <你的仓库地址> ws-longconn-lab
cd ws-longconn-lab
npm install        # 安装 ws 依赖
```

## 用法

### Server（跑在一台常开的机器上，建议公网 VPS）

```bash
node ws-lab.js server [port] [serverPingSec]
# 或
npm run server      # 等价于 node ws-lab.js server 9931 0
```

| 参数 | 默认 | 说明 |
|------|------|------|
| `port` | `9931` | 监听端口 |
| `serverPingSec` | `0` | 服务端每隔多少秒给客户端发一次 ping；`0` = 永远静默（**最严苛，推荐**） |

> 记得在云服务器的**安全组 / 防火墙**放行该端口（TCP）。

### Client（每台被测机器上跑）

```bash
node ws-lab.js client ws://<server-ip>:9931 [clientPingSec]
```

| 参数 | 默认 | 说明 |
|------|------|------|
| `ws://host:port` | （必填） | server 地址 |
| `clientPingSec` | `0` | 客户端每隔多少秒发一次 ping 保活；`0` = 不主动保活（**最严苛**） |

按 `Ctrl-C` 退出时会打印一次「最终」汇总。

#### 绕过 CDN：直连源站 IP（wss）

如果 server 的域名挂在 Cloudflare 等 CDN 后面，CDN 会对 WebSocket 施加自己的**空闲超时**（Cloudflare 约 100 秒），把空闲长连接掐断——这会污染"客户端网络是否稳定"的测量。绕过办法：**用源站 IP 直连**，并通过环境变量补上 TLS SNI 和 Host：

```bash
WSLAB_SNI=wstest.example.com WSLAB_INSECURE=1 \
  node ws-lab.js client wss://<源站IP>:443 0
```

| 环境变量 | 作用 |
|----------|------|
| `WSLAB_SNI` | TLS SNI + HTTP `Host` 头都设成该域名：证书匹配 + 反代（Nginx）按 `server_name` 正确路由 |
| `WSLAB_INSECURE=1` | 跳过证书校验（因为 URL 用的是 IP，诊断场景可接受） |

这样连接直达源站、不经 CDN，又是 TLS（对本机的代理/TUN 透明，不会被改写明文 WS 的握手）。

## 推荐实验流程

### 1）跨机对比（定位"是哪台机器"）

server 跑起来后，在每台待测机器上各跑一个**完全空闲**的 client：

```bash
node ws-lab.js client ws://<server-ip>:9931 0
```

挂 1~2 小时，对比各机器汇总里的 **「频率 X/h」** 和 **「平均存活」**。断得多、活得短的那台就是有问题的机器。

### 2）A/B 保活对照（定位"原因 + 解法"）

在**有问题的那台**机器上，同时跑两个 client：

```bash
node ws-lab.js client ws://<server-ip>:9931 0      # A：完全空闲
node ws-lab.js client ws://<server-ip>:9931 20     # B：每 20 秒保活
```

- **A 断、B 不断** → 是**空闲连接被 NAT / AP 回收**（空闲超时）。解法：缩短应用层保活间隔（让心跳间隔 < 中间设备的空闲超时）。
- **A、B 都断** → 不是空闲超时，是**链路本身在抖**（Wi-Fi 微断 / 漫游 / 信号差）。解法：换有线 / 换信道 / 靠近 AP。

## 输出示例

server：
```
16:04:32 [server] 监听 :9931  serverPing=0s  host=vps-1
16:04:56 [server] + 连接 ::ffff:1.2.3.4:62943
17:10:13 [server] - 断开 ::ffff:1.2.3.4:62943 code=1006
```

client：
```
16:04:56 [client] 连接 ws://1.2.3.4:9931  clientPing=0s  host=mac-mini-bad
16:04:56 [client] 已连接 (第 1 次) host=mac-mini-bad
16:34:18 [client] ✗ 断开 code=1006 存活 1762s (累计断开 1)
16:34:20 [client] 已连接 (第 2 次) host=mac-mini-bad
...
17:04:56 [汇总] 运行 1.00h | 断开 3 次 | 频率 3.00/h | 平均存活 1100s | 关闭码 1006×3
```

## 结果判读

| 现象 | 含义 | 下一步 |
|------|------|--------|
| 某台 client 断得明显多、关闭码集中在 `1006` | 该机器的网络路径在异常掐断空闲长连接 | 继续做 A/B 对照定位原因 |
| 各台 client 断开频率相近且都很低 | 网络路径正常，问题不在网络 | 回到业务侧（程序 / 依赖版本等）排查 |
| 关闭码是 `1000`/`1001` | 服务端主动正常关闭（本工具的 server 不会，除非你改了逻辑） | 一般无需处理 |
| A（空闲）断、B（保活）不断 | 空闲超时（NAT/AP 回收） | 缩短业务侧心跳间隔 |
| A、B 都断 | 链路抖动 | 换有线 / 排查 Wi-Fi |

## 常见问题

- **client 一直 `ECONNREFUSED`**：server 没起、IP/端口写错、或防火墙没放行端口。
- **想长期后台跑**：用 `nohup node ws-lab.js client ws://... 0 > client.log 2>&1 &`，或 `tmux` / `screen`。
- **关闭码总是 1006**：1006 是"无 close 帧的异常关闭"的统称，正是中间设备掐断 TCP 时客户端看到的码——这正是本工具要捕捉的目标信号。

## License

MIT
