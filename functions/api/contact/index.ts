import { labContact } from "../../../src/api/labContact";

export const onRequestGet = async () => Response.json(labContact);

// Do not read, retain or echo messages submitted by older clients.
export const onRequestPost = async () => Response.json(
  {
    ok: false,
    error: "This endpoint cannot send messages. Please email ChemVault directly.",
    ...labContact,
  },
  { status: 405, headers: { Allow: "GET", "Cache-Control": "no-store" } },
);
