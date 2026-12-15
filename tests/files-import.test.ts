// @vitest-environment node
// Keep Response, Blob and File in the same Web API implementation.
import { describe, expect, it } from "vitest";
import { sanitizeLocalReturnTo } from "../src/auth/userSystem";
import { fileNameFromDisposition, readFilesImport, withoutFileName } from "../src/files/filesImport";

describe("Files handoff", () => {
  it("keeps the selected ID, without forwarding legacy names at login", () => {
    const path = "/analyse?source=files&filesFileId=sample&fileName=one.csv&fileName=two.csv#upload";
    const expected = "/analyse?source=files&filesFileId=sample#upload";
    expect(withoutFileName(path)).toBe(expected);
    expect(sanitizeLocalReturnTo(encodeURIComponent(path))).toBe(expected);
    expect(sanitizeLocalReturnTo("/analyse?filesFileId=id&fileName=50%.csv")).toBe("/analyse?filesFileId=id");
    expect(withoutFileName("/analyse?fileName=only.csv")).toBe("/analyse");
    expect(sanitizeLocalReturnTo("//other.invalid/analyse")).toBe("/history");
    expect(sanitizeLocalReturnTo("/api/auth/me")).toBe("/history");
    expect(sanitizeLocalReturnTo("/api?next=history")).toBe("/history");
    expect(sanitizeLocalReturnTo("/analyse?source=files&filesFileId=sample")).toBe("/analyse?source=files&filesFileId=sample");
  });

  it("uses the encoded name in preference to an ASCII fallback", () => {
    const name = "环己烷 ¹H ('A'); 50%.csv";
    const header = "attachment; filename=\"fallback.csv\"; filename*=UTF-8''" + encodeURIComponent(name);
    expect(fileNameFromDisposition(header)).toBe(name);
    expect(fileNameFromDisposition('inline; filename="Lab; sample.csv"')).toBe("Lab; sample.csv");
    expect(fileNameFromDisposition("attachment; filename=example.csv; filename*=UTF-8''%xx")).toBe("example.csv");
    expect(fileNameFromDisposition("attachment; filename*=UTF-8''..%2Fexample.csv")).toBeNull();
    expect(fileNameFromDisposition(null)).toBeNull();
  });

  it("requires a readable, named document before attaching data", async () => {
    const headers = { "Content-Disposition": 'attachment; filename="sample.csv"', "Content-Type": "text/csv" };
    const file = await readFilesImport(new Response("a,b\n1,2", { headers }));
    expect(file).toMatchObject({ type: "text/csv", name: "sample.csv", size: 7 });
    expect(new Uint8Array(await file.arrayBuffer())).toEqual(new TextEncoder().encode("a,b\n1,2"));
    await expect(readFilesImport(new Response("", { headers }))).rejects.toThrow("empty");
    await expect(readFilesImport(new Response("data"))).rejects.toThrow("name");
    await expect(readFilesImport(new Response("data", { status: 403 }))).rejects.toThrow("access");
    await expect(readFilesImport(new Response("data", { status: 503 }))).rejects.toThrow("reach Files");
  });
});
