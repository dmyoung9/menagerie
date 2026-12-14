export async function copyLink(value: string) {
  if (navigator.clipboard) {
    await navigator.clipboard.writeText(value);
  } else {
    const field = document.createElement('textarea');
    field.value = value;
    field.style.cssText = 'position:fixed;opacity:0;pointer-events:none';
    document.body.append(field);
    field.select();
    try {
      if (!document.execCommand('copy'))
        throw new Error('Clipboard not available');
    } finally {
      field.remove();
    }
  }
}
