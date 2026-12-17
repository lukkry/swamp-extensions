import { SaxesParser } from "npm:saxes@6.0.0";

const ENVELOPE = "FlexStatementResponse";
const FIELDS = new Set(["Status", "ReferenceCode", "ErrorCode"]);

type FlexResponse =
  | { kind: "report" }
  | { kind: "success"; reference: string }
  | { kind: "failure"; code: string };

export function inspectXml(
  bytes: Uint8Array,
  operation: "SendRequest" | "GetStatement",
): FlexResponse {
  const protocolError = () =>
    new Error(`${operation}: invalid Flex XML response`);
  let root: string | undefined;
  let depth = 0;
  let field: string | undefined;
  const fields = new Map<string, string>();

  try {
    const encoding = bytes[0] === 0xff && bytes[1] === 0xfe ||
        bytes[0] === 0x3c && bytes[1] === 0
      ? "utf-16le"
      : bytes[0] === 0xfe && bytes[1] === 0xff ||
          bytes[0] === 0 && bytes[1] === 0x3c
      ? "utf-16be"
      : "utf-8";
    let xml: string;
    let invalidEncoding = false;
    try {
      xml = new TextDecoder(encoding, { fatal: true }).decode(bytes);
    } catch {
      // Recover the root name for diagnostics only.
      xml = new TextDecoder(encoding).decode(bytes);
      invalidEncoding = true;
    }
    const parser = new SaxesParser({ xmlns: true });
    parser.on("doctype", () => {
      throw protocolError();
    });
    parser.on("opentagstart", ({ name }) => {
      if (root !== undefined) return;
      root = name.slice(name.lastIndexOf(":") + 1);
      if (invalidEncoding) throw protocolError();
    });
    parser.on("opentag", (tag) => {
      depth++;
      if (field) throw protocolError();
      if (root === ENVELOPE && depth === 2 && FIELDS.has(tag.local)) {
        if (fields.has(tag.local)) throw protocolError();
        field = tag.local;
        fields.set(field, "");
      }
    });
    const append = (value: string) => {
      if (field) fields.set(field, fields.get(field) + value);
    };
    parser.on("text", append);
    parser.on("cdata", append);
    parser.on("closetag", () => {
      if (depth === 2) field = undefined;
      depth--;
    });
    parser.write(xml);
    // Finish scanning a root name when the body ends mid-opening tag.
    if (root === undefined) parser.write(" ");
    parser.close();
  } catch {
    if (operation === "GetStatement" && root !== ENVELOPE) {
      throw new Error(
        "GetStatement: invalid XML report; select XML in the saved Flex Query",
      );
    }
    throw protocolError();
  }

  if (root !== ENVELOPE) {
    if (operation === "GetStatement") return { kind: "report" };
    throw protocolError();
  }
  const status = fields.get("Status")?.trim();
  const reference = fields.get("ReferenceCode");
  const code = fields.get("ErrorCode")?.trim();
  if (
    status === "Success" && operation === "SendRequest" &&
    reference?.trim() && !fields.has("ErrorCode")
  ) {
    return { kind: "success", reference };
  }
  if (status === "Fail" && code && !fields.has("ReferenceCode")) {
    return { kind: "failure", code };
  }
  throw protocolError();
}
