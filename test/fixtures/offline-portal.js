// Stdio test preload. Serve only the fixture response for each portal endpoint.
import { readFileSync } from "node:fs";
import { join } from "node:path";

globalThis.fetch = async (url) => {
  const responses = JSON.parse(readFileSync(join(process.env.DYNAMSOFT_LICENSE_HOME, "portal.json"), "utf8"));
  const endpoint = new URL(url).pathname.split("/").at(-1);
  if (!Object.hasOwn(responses, endpoint)) throw new Error("Unexpected fixture endpoint");
  return Response.json(responses[endpoint]);
};
