import { useEffect, useState } from "react";
import { fetchWithAuth, getStoredUser } from "../auth/client";

export type Project = { id: string; name: string; workspaceId: string };
export type Workspace = { id: string; name: string; role: string };

export async function getCollection<T>(url: string) {
  const response = await fetchWithAuth(url);
  if (!response.ok)
    throw new Error(response.status === 401 ? "Sign in to access your workspace." : "Unable to load your workspace.");
  return (await response.json()) as T;
}

export function useProjects() {
  const [projects, setProjects] = useState<Project[]>([]);
  const [error, setError] = useState("");
  useEffect(() => {
    if (!getStoredUser()) return;
    let active = true;
    getCollection<Project[]>("/api/projects")
      .then((data) => {
        if (active) setProjects(data);
      })
      .catch((err: Error) => {
        if (active) setError(err.message);
      });
    return () => {
      active = false;
    };
  }, []);
  return { projects, error };
}
