'use strict';
const net = require('net');
const ID = 'ImaLocalHub-instance-v1\n';

// OS-owned socket: simultaneous starts are atomic; a crash releases it automatically.
async function acquireInstance(port = 18079) {
  const server = net.createServer(socket => { socket.on('error', () => {}); socket.end(ID); });
  try {
    await new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen({ port, host: '127.0.0.1', exclusive: true }, resolve);
    });
    server.removeAllListeners('error');
    server.on('error', e => console.error('单实例锁异常:', e.message));
    return server;
  } catch (e) {
    if (e.code !== 'EADDRINUSE') throw e;
    const isHub = await new Promise(resolve => {
      let text = '';
      const client = net.connect({ port, host: '127.0.0.1' });
      const finish = value => { client.destroy(); resolve(value); };
      client.setTimeout(2000, () => finish(false));
      client.on('error', () => finish(false));
      client.on('data', data => { text += data; if (text.includes('\n') || text.length > 100) finish(text === ID); });
      client.on('end', () => finish(text === ID));
    });
    if (!isHub) throw new Error('启动锁端口被其他程序占用，请关闭冲突程序后重试');
    return null;
  }
}
module.exports = { acquireInstance };
