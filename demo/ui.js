"use strict";
// What the demo adds around the app, loaded after public/app.js: the bar at
// the top, a PDF in place of the printer, and notes where a part is off.
// app.js's functions and state are plain globals, so the few that need a
// different ending here are replaced by name; nothing in public/ is edited.
{
  const el = (html) => {
    const t = document.createElement("template");
    t.innerHTML = html.trim();
    return t.content.firstElementChild;
  };

  /* ---------- one window for everything the demo has to say ---------- */
  const modal = el(`<div class="modal noprint" role="dialog" aria-modal="true" aria-labelledby="demoTitle"><div class="box demobox">
    <h2 id="demoTitle"></h2><div id="demoBody"></div>
    <div class="btnbar"><span id="demoActions"></span><button class="btn ghost" id="demoClose">Close</button></div></div></div>`);
  document.body.appendChild(modal);
  let opener;
  const close = () => {
    modal.classList.remove("on");
    if (opener) opener.focus();
  };
  const show = (title, body, actions = []) => {
    opener = document.activeElement;
    modal.querySelector("h2").textContent = title;
    modal.querySelector("#demoBody").replaceChildren(...body);
    modal.querySelector("#demoActions").replaceChildren(...actions);
    modal.classList.add("on");
    (actions[0] || modal.querySelector("#demoClose")).focus();
  };
  modal.addEventListener("click", (e) => (e.target === modal || e.target.id === "demoClose") && close());
  document.addEventListener("keydown", (e) => e.key === "Escape" && modal.classList.contains("on") && close());

  /* ---------- a PDF in place of the printer ---------- */
  let pdfUrl;
  window.silentPrint = async (id, label) => {
    try {
      const { document: doc, lines, payments } = await fetchJSON(`/api/documents/${id}`);
      preparePrintDOM(draftFromDocument(doc, lines, payments)); // the app's own print layout and shrink-to-fit
      document.body.classList.remove("p-bill");
      const sheet = $("#printBill .inv, #printBill .sheet");
      const scale = Number(sheet.style.zoom) || 1;
      const blob = await Demo.billPdf({ html: $("#printBill").innerHTML, scale, css: $("#appCss").textContent, title: `${kindLabel(doc.kind)} ${doc.number} (sample)` });
      if (pdfUrl) URL.revokeObjectURL(pdfUrl);
      pdfUrl = URL.createObjectURL(blob);
      const link = (text, cls, attr) => Object.assign(el(`<a class="btn ${cls}" ${attr}></a>`), { textContent: text, href: pdfUrl });
      const save = link("Download", "ghost", "");
      save.download = `sample-${doc.number.replace(/[\\/]/g, "-")}.pdf`;
      show(`${label} is ready as a PDF`, [el(`<p>In the shop this goes straight to the counter printer. Here it opens as a file, marked as a sample.</p>`)], [link("Open the PDF", "stamp", `target="_blank" rel="noopener"`), save]);
      return true;
    } catch (err) {
      toast(`${label}: could not make the PDF (${err.message || "unknown error"})`, true);
      return false;
    }
  };
  $("#btnSave").textContent = "Save & make PDF";
  $("#btnSaveNoPrint").textContent = "Save without a PDF";
  $("#btnPrint").textContent = "Print this draft from the browser";
  $("#btnPrintLast").textContent = "PDF of this bill";
  $("#btnClear").closest(".btnbar").nextElementSibling.textContent =
    "Saving reduces the stock and assigns the bill number. In the shop the bill then goes straight to the printer; here it opens as a PDF.";
  const lastCard = window.renderLastBillCard;
  window.renderLastBillCard = () => {
    lastCard();
    const info = $("#lastBillInfo");
    const words = { " · not printed": " · saved", " · printing…": " · making the PDF…", " · printed": " · PDF ready", " · printing failed": " · no PDF" };
    for (const [from, to] of Object.entries(words)) if (info.textContent.endsWith(from)) info.textContent = info.textContent.slice(0, -from.length) + to;
  };
  new MutationObserver(() => $$("[data-reprint]").forEach((b) => b.textContent === "Print" && (b.textContent = "PDF"))).observe($("#billsBody"), { childList: true, subtree: true });

  /* ---------- parts that are off ---------- */
  $("#page-setup").prepend(el(`<p class="demonote">Setup is read-only in this demo. In the shop, the shop's details, tax and bank details, printer, backups and e-mail are all set here.</p>`));
  for (const part of $$("#page-setup > :not(.demonote)")) part.inert = true;
  window.renderOpsHealth = () => {
    $("#opsHealthBox").textContent = "In the shop this shows the last backup, e-mail and weekly export. All three are off in this demo.";
  };
  window.refreshPrinterStatus = async () => {};
  $("#dFinishBtn").onclick = async () => {
    const { text } = await fetchJSON("/api/daily-summary/preview");
    const pre = el(`<pre class="demomail" tabindex="0"></pre>`);
    pre.textContent = text;
    show("The day's summary", [el(`<p>In the shop this button backs up the data and e-mails this to the owner. Both are off here, so this is the text the owner would get.</p>`), pre]);
  };

  /* ---------- the bar, and a way in ---------- */
  const sample = () => {
    $('[data-go="bill"]').click();
    const inStock = (text) => ITEMS.find((i) => i.qty >= 2 && i.description.includes(text));
    const lines = [inStock("185/65") || inStock("Radial") || inStock(""), inStock("5W-30") || inStock("Coolant")].filter(Boolean);
    newDraft();
    draft.type = "TAX";
    draft.party = { name: "Demo Transport Co.", addr: "Plot 12, Transport Nagar, Demo City", gstin: "00-DEMO-BUYER-1", phone: "", state: "Demo State", state_code: "00" };
    draft.place_of_supply = "Demo State";
    bindDraft();
    resetBillPayment();
    lines.forEach(addLine);
    toast("Sample invoice filled in. Choose how it was paid, then Save & make PDF.");
    $("#bPayCard").scrollIntoView({ behavior: "smooth", block: "center" });
  };
  const tour = () =>
    show("What to try", [
      el(`<ol class="demolist">
        <li><b>Make an estimate.</b> On Make a bill, search for an item such as 185 or oil, choose how it was paid, and save.</li>
        <li><b>Turn it into a GST invoice.</b> Before saving, change Document to Tax invoice. The same lines gain HSN codes, CGST and SGST.</li>
        <li><b>Split or part-pay it.</b> Choose Cash + UPI, or Other / part payment. What is left shows up under Outstanding.</li>
        <li><b>Correct the stock.</b> On Stock, adjust an item after a shelf count. Price history shows every price change.</li>
        <li><b>Hand it to the accountant.</b> On Saved bills, use Export for accountant (Excel).</li>
        <li><b>Close the day.</b> Finish for the day shows the summary the owner gets each evening.</li>
      </ol>`),
      el(`<p><b>Off in this demo:</b> the printer, e-mail, backups, restarts and changes to Setup. The app is the same code the public repository holds, running on a database inside this page.</p>`),
      el(`<p>The <a href="https://github.com/yashkaushal95/counter-desk" target="_blank" rel="noopener">repository</a> has the case study.</p>`),
    ]);
  const bar = el(`<div class="demobar noprint" role="region" aria-label="About this demo">
    <span><b>Demo.</b> Made-up shop and data, running in this tab only. Nothing is sent anywhere, and a reload starts again.</span>
    <button type="button" id="demoSample">Fill in a sample invoice</button><button type="button" id="demoTour">What to try</button></div>`);
  document.body.prepend(bar);
  new ResizeObserver(() => document.documentElement.style.setProperty("--demobar", `${bar.offsetHeight}px`)).observe(bar);
  $("#demoSample").onclick = sample;
  $("#demoTour").onclick = tour;

  if (!crypto.randomUUID) crypto.randomUUID = () => [...crypto.getRandomValues(new Uint8Array(16))].map((b) => b.toString(16).padStart(2, "0")).join("");
  Promise.all([Demo.loadFonts(window), Demo.start()]).then(
    () => draft && renderPreview(),
    (err) => (bar.firstElementChild.textContent = `The demo could not start in this browser (${err.message || err}). A current version of Chrome, Edge, Firefox or Safari should run it.`)
  );
}
