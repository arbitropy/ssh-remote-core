// src/shell.ts
function shellWords(input) {
  const words = [];
  let word = "";
  let quoteChar = null;
  let escaped = false;
  for (const ch of input.trim()) {
    if (escaped) {
      word += ch;
      escaped = false;
      continue;
    }
    if (ch === "\\" && quoteChar !== "'") {
      escaped = true;
      continue;
    }
    if (quoteChar) {
      if (ch === quoteChar) quoteChar = null;
      else word += ch;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quoteChar = ch;
      continue;
    }
    if (/\s/.test(ch)) {
      if (word) {
        words.push(word);
        word = "";
      }
    } else word += ch;
  }
  if (escaped || quoteChar) throw new Error("Incomplete quoting or escaping in SSH command");
  if (word) words.push(word);
  return words;
}
function quote(value) {
  return `'${value.replace(/'/g, `'"'"'`)}'`;
}
export {
  quote,
  shellWords
};
