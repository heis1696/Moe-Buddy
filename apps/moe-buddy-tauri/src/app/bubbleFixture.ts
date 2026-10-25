/**
 * 气泡选项模式的开发夹具入口。本模块只被 `import.meta.env.DEV` 守卫下的
 * 动态导入引用：生产构建中 DEV 被替换为 false，该 chunk 被构建级排除，
 * 而不是渲染后再隐藏。
 */

export function attachBubbleFixture(openChoice: () => void): () => void {
  const button = document.createElement('button');
  button.type = 'button';
  button.textContent = '夹具：选项气泡';
  button.setAttribute('aria-label', '开发夹具：打开选项气泡');
  button.style.cssText =
    'position:absolute;left:10px;bottom:30px;font-size:10px;padding:2px 6px;opacity:.6;';
  button.addEventListener('click', openChoice);
  document.body?.appendChild(button);

  const onKeydown = (event: KeyboardEvent): void => {
    if (event.ctrlKey && event.altKey && event.key === '9') {
      event.preventDefault();
      openChoice();
    }
  };
  window.addEventListener('keydown', onKeydown);

  return () => {
    button.remove();
    window.removeEventListener('keydown', onKeydown);
  };
}
