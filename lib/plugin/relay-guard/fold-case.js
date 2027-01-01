// How a disk that ignores letter case (macOS by default) compares names: it
// also takes composed and decomposed spellings (NFC, NFD) as one, and folds
// letters that lower-casing alone keeps apart (U+017F long s is s).
const kNonAscii = /[^\x00-\x7f]/;
const foldCase = (text) => {
  const value = String(text);
  return kNonAscii.test(value) ? value.normalize("NFC").toUpperCase().toLowerCase().normalize("NFC") : value.toLowerCase();
};

module.exports = { foldCase };
