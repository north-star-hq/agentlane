const plain = (text: string) => text.replaceAll(/\s+/g, ' ').trim().toLowerCase();

/** Whether `text` has `part` in it, whatever their case and line breaks. */
export function containsText(text: string, part: string): boolean {
  return plain(text).includes(plain(part));
}
