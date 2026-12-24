// Loaded at document_start so these capture listeners run before any handler the page registers.
// content.js (loaded later, in the same isolated world) decides what to do while an overlay is open;
// with no overlay open every key passes straight through to the site.
for (const type of ["keydown", "keypress", "keyup"]) {
    window.addEventListener(type, (event) => globalThis.scrollShiftKeyHandler?.(event), true);
}
