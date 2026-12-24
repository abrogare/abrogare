// cheerio 1.2.0 needs domutils 3, whose six denial-of-service advisories
// (GHSA-42h4-gpjh-8xhf, GHSA-67qx-9g9r-35qr, GHSA-qx47-vpjg-465w,
// GHSA-f3vc-4w2g-4762, GHSA-5pwf-qwq7-cwxj, GHSA-pvqx-4ghw-x6gp) are fixed only
// in 4.1.0. domutils 4 dropped seven helpers that cheerio's packages still call,
// so this package serves the patched release and adds those helpers back.
//
// Remove it, the root "domutils" dependency and override, and `install-links` in
// .npmrc once a cheerio release accepts domutils 4.
export * from "domutils-v4";
export { hasChildren, isCDATA, isComment, isDocument, isTag, isText } from "domhandler";

export function findOneChild(test, nodes) {
  return nodes.find(test);
}
