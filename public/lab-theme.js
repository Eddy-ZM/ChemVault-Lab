try {
  document.documentElement.classList.toggle("dark", localStorage.getItem("chemvault_lab_theme") === "dark");
} catch {
  // The default remains light if the browser disallows saved preferences.
}
