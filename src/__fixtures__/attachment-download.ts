/** Fixture: one successful attachment download, after which the process must exit on its own. */
import { processFiles } from "../simulation/utils";

processFiles([{ fileName: "a.txt", contentType: "text/plain", downloadUrl: process.env.FILE_URL ?? "" }]).then((files) =>
  console.log(`downloaded ${files?.length}`),
);
