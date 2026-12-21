// 预加载在被测后端之前。Node 24 的 --permission 负责限制文件和子进程，
// 此处拦截误发的网络请求。只测试受信任的构建，不能把它当作恶意代码沙箱。
const net = require('node:net');
const dns = require('node:dns');
const dgram = require('node:dgram');
function deny() {
  process.stderr.write('离线检查中禁止联网\n');
  process.exit(78);
}
globalThis.fetch = deny;
globalThis.WebSocket = deny;
net.Socket.prototype.connect = deny;
net.Server.prototype.listen = deny;
dgram.Socket.prototype.bind = deny;
dgram.Socket.prototype.connect = deny;
dgram.Socket.prototype.send = deny;
for (const api of [dns, dns.promises, dns.Resolver.prototype, dns.promises.Resolver.prototype]) {
  for (const method of Object.getOwnPropertyNames(api)) {
    if (/^(lookup|resolve|reverse)/.test(method)) api[method] = deny;
  }
}
require('node:module').syncBuiltinESMExports();
