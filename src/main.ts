import './style.css';
import { SenderView } from './ui/sender';
import { ReceiverView } from './ui/receiver';
import { setupInstall, registerServiceWorker } from './ui/install';

// 唔准俾其他網頁用 iframe 包住（防 clickjacking：外面蓋一層透明嘢，引你撳
// 「開始播放」或者揀檔案）。有 service worker 嘅話，佢加嘅 CSP header 已經
// 有 frame-ancestors 'none'；呢度係第一次開、未有 SW 嗰陣嘅後備
if (window.top !== window.self) {
  const p = document.createElement('p');
  p.textContent = '為咗安全，QRTRANS 唔可以喺其他網頁入面打開。請直接開呢個網址。';
  document.body.replaceChildren(p);
  throw new Error('QRTRANS 唔准喺 iframe 入面行');
}

/**
 * 入口：發送 / 接收兩個 tab 嘅切換。
 *
 * 兩邊共用同一份 protocol/ 同 codec/ —— 所以「雙向」唔使寫兩套邏輯，
 * 每部機都可以做發送端或者接收端。
 */

type Mode = 'send' | 'receive';

const sendView = document.querySelector<HTMLElement>('#view-send');
const receiveView = document.querySelector<HTMLElement>('#view-receive');
if (!sendView || !receiveView) throw new Error('搵唔到主要 view 元素');

const sender = new SenderView(sendView);
const receiver = new ReceiverView(receiveView);

let current: Mode | null = null;

/**
 * 轉模式。離開嘅嗰邊傳緊嘢就先問一句 —— 撳錯 tab、或者 Android 嘅返回
 * 手勢，唔應該一下就斷咗成個傳輸（發送端重新開始會換過新 session，
 * 接收端就要由頭收過）。
 */
function setMode(mode: Mode): boolean {
  if (mode === current) return true;
  const leaving = current === 'send' ? sender : current === 'receive' ? receiver : null;
  if (leaving?.isBusy) {
    const question =
      current === 'send' ? '播緊檔案，轉去接收會停止播放。確定？' : '接收緊檔案，轉去發送會停止掃描。確定？';
    if (!confirm(question)) {
      // 返回手勢已經改咗網址：改返做而家嘅模式，唔好兩者對唔上
      history.replaceState(null, '', `#${current}`);
      return false;
    }
  }

  // 離開一個模式一定要收皮：唔可以留住相機開住、或者 QR 繼續閃
  if (mode === 'send') receiver.stop();
  else sender.stop();
  current = mode;

  sendView!.hidden = mode !== 'send';
  receiveView!.hidden = mode !== 'receive';

  for (const tab of tabs) {
    const selected = tab.dataset.mode === mode;
    tab.setAttribute('aria-selected', String(selected));
    // 標準 tab 做法：淨係揀咗嗰個喺 Tab 鍵次序入面，其餘用方向鍵
    tab.tabIndex = selected ? 0 : -1;
  }
  if (location.hash !== `#${mode}`) location.hash = mode;
  return true;
}

const tabs = [...document.querySelectorAll<HTMLButtonElement>('.tab')];
for (const tab of tabs) {
  tab.addEventListener('click', () => setMode(tab.dataset.mode as Mode));
  tab.addEventListener('keydown', (e) => {
    const index = tabs.indexOf(tab);
    const next =
      e.key === 'ArrowRight' ? tabs[(index + 1) % tabs.length]
      : e.key === 'ArrowLeft' ? tabs[(index - 1 + tabs.length) % tabs.length]
      : e.key === 'Home' ? tabs[0]
      : e.key === 'End' ? tabs.at(-1)
      : undefined;
    if (!next) return;
    e.preventDefault();
    if (setMode(next.dataset.mode as Mode)) next.focus();
  });
}

window.addEventListener('hashchange', () => {
  const mode = location.hash.slice(1);
  if (mode === 'send' || mode === 'receive') setMode(mode);
});

// 分享 URL 嗰陣可以直接指定模式：`…/#receive`
const initial = location.hash.slice(1);
setMode(initial === 'receive' ? 'receive' : 'send');

// 離開頁面（關閉、導覽去第度、入 bfcache）都要即刻放開相機 —— 唔好留住個綠燈著住。
// 註：淨係切 tab／切 app 唔會觸發 pagehide；手機系統嗰陣會自己暫停鏡頭，
// 返嚟之後如果條 track 斷咗，接收端會自動重開（見 ReceiverView.recoverCamera）
window.addEventListener('pagehide', () => {
  sender.stop();
  receiver.stop();
});

// 裝落主畫面 + 離線能力
setupInstall();
registerServiceWorker(() => sender.isBusy || receiver.isBusy);
