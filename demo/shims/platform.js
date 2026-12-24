"use strict";
// Takes the place of src/platform/ (mac.js, win.js): there is no shop laptop.
module.exports = {
  defaultDataDir: () => "/demo",
  defaultBackupDir: () => "off in the demo",
  listPrinters: async () => [],
  printerStatus: async () => ({ online: false, message: "Printing is off in the demo" }),
  printPdf: async () => { throw new Error("Printing is off in the demo"); },
};
