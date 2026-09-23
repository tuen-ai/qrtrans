/** 攞一個一定要存在嘅 DOM 元素；冇就即刻掟錯（index.html 同程式碼對唔上）。 */
export function must<T extends HTMLElement>(root: ParentNode, selector: string): T {
  const el = root.querySelector<T>(selector);
  if (!el) throw new Error(`搵唔到 DOM 元素：${selector}`);
  return el;
}

/**
 * 顯示一句錯誤／提示；空字串就收埋。
 *
 * 先顯示、後寫字：`role="alert"` 係靠「內容變咗」先會讀出嚟，喺隱藏
 * 狀態寫入嘅字有啲讀屏軟件會漏。
 */
export function setMessage(el: HTMLElement, message: string): void {
  if (message === '') {
    el.hidden = true;
    el.textContent = '';
    return;
  }
  el.hidden = false;
  el.textContent = message;
}
