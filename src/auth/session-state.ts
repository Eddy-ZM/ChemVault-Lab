import { createContext, useContext } from "react";
import type { LabUser } from "./client";

export type Session = {
  user: LabUser | null;
  state: "anonymous" | "checking" | "verified" | "expired" | "unavailable";
};

export const anonymous: Session = { user: null, state: "anonymous" };
export const checking: Session = { user: null, state: "checking" };
export const LabSession = createContext<Session>(anonymous);
export const useSession = () => useContext(LabSession);
