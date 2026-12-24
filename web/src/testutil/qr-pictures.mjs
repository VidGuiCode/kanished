// A worker that draws texts with our QR encoder and with qrcode-generator, for ui/qr-code.test.ts. In the
// thread of the tests, coverage counts every branch and makes hundreds of codes take ten times as long.
import { parentPort, workerData } from "node:worker_threads";
import qrcode from "qrcode-generator";
import { qrCode } from "../ui/qr-code.ts";

// picture shows a code as lines of text, so that a difference can be read in the message of the test.
function picture(size, isDark) {
  const line = Array.from({ length: size }, (_, i) => i);
  return line.map((row) => line.map((col) => (isDark(row, col) ? "#" : ".")).join("")).join("\n");
}

parentPort.postMessage(workerData.map((text) => {
  const rows = qrCode(text);
  const library = qrcode(0, "M");
  library.addData(text);
  library.make();
  return {
    ours: picture(rows.length, (row, col) => rows[row][col]),
    library: picture(library.getModuleCount(), library.isDark),
  };
}));
