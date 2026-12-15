import { getFileExtension } from "./fileTypes";

// Older Files links included a display name. Only the authorised response can
// identify the file, so never forward the old hint when resuming a session.
export function withoutFileName(path: string): string {
  const [route, ...fragment] = path.split("#");
  const queryAt = route.indexOf("?");
  if (queryAt < 0) return path;
  const params = new URLSearchParams(route.slice(queryAt + 1));
  if (!params.has("fileName")) return path;
  params.delete("fileName");
  const query = params.toString();
  return route.slice(0, queryAt) + (query ? "?" + query : "") + (fragment.length ? "#" + fragment.join("#") : "");
}

export function fileNameFromDisposition(header: string | null): string | null {
  if (!header) return null;
  const encoded = /(?:^|;)\s*filename\*\s*=\s*UTF-8'[^']*'([^;]+)/i.exec(header)?.[1];
  if (encoded) {
    try {
      const name = decodeURIComponent(encoded.trim());
      if (isFileName(name)) return name;
    } catch {
      // A damaged extended value may still have a usable ASCII fallback.
    }
  }
  const match = /(?:^|;)\s*filename\s*=\s*(?:"((?:\\.|[^"\\])*)"|([^;]+))/i.exec(header);
  const name = match?.[1]?.replace(/\\(["\\])/g, "$1") ?? match?.[2]?.trim();
  return name && isFileName(name) ? name : null;
}

function isFileName(name: string) {
  return !!name.trim() && !/[\\/]/.test(name) && !Array.from(name).some((char) => char.charCodeAt(0) < 32);
}

export async function readFilesImport(response: Response): Promise<File> {
  if (!response.ok) {
    if (response.status === 401) throw new Error("Your session has expired. Sign in again to import this file.");
    if (response.status === 403 || response.status === 404) {
      throw new Error("This file is unavailable to your account. Check your access in Files or choose another document.");
    }
    throw new Error("Lab could not reach Files. Try again or choose a document from your device.");
  }
  const name = fileNameFromDisposition(response.headers.get("content-disposition"));
  if (!name) throw new Error("Files did not provide a name. Retry the import or select the document from your device.");
  if (!getFileExtension(name)) throw new Error("Lab cannot read this format. Choose one of the file types listed below.");
  const blob = await response.blob();
  if (!blob.size) throw new Error("This file is empty. Check the original in Files or choose another document.");
  return new File([blob], name, { type: blob.type });
}
