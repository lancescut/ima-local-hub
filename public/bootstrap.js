'use strict';
// Browser tabs share this lock too; a copied URL cannot create another active editor.
async function openSingleWindow() {
  const loadApp = () => { const script = document.createElement('script'); script.src = '/app.js'; document.body.appendChild(script); };
  if (!navigator.locks) { document.body.textContent = '请使用最新版 Microsoft Edge 打开 ImaLocalHub。'; return; }
  await navigator.locks.request('ImaLocalHub-management', { ifAvailable: true }, async lock => {
    if (!lock) {
      document.body.innerHTML = '<main style="max-width:520px;margin:15vh auto;font-family:system-ui;padding:32px"><h1>ImaLocalHub 已打开</h1><p>请返回已有窗口继续操作。关闭原窗口后，可以在这里重新打开。</p><button onclick="location.reload()">重新打开</button></main>';
      return;
    }
    loadApp();
    await new Promise(resolve => window.addEventListener('pagehide', resolve, { once: true }));
  });
}
window.addEventListener('pageshow', event => { if (event.persisted) location.reload(); });
openSingleWindow();
