"use strict";
// Takes the place of src/pdf.js, which drives Chrome on the shop laptop.
// In the demo the page draws the PDF itself: see ../pdf.js.
module.exports = { printDocument: async () => { throw new Error("Printing is off in the demo"); } };
