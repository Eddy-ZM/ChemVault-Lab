import { Moon, Sun } from "lucide-react";
import { createElement, useEffect, useState } from "react";
import { NavLink, Outlet } from "react-router-dom";
import { LoginPanel } from "./LoginPanel";

const footerGroups = [
  {
    title: "Product",
    links: [
      { label: "Overview", to: "/" },
      { label: "Analyse", to: "/analyse" },
      { label: "Dashboard", to: "/dashboard" },
      { label: "Exports", to: "/exports" },
    ],
  },
  {
    title: "Resources",
    links: [
      { label: "Features", to: "/features" },
      { label: "Use cases", to: "/use-cases" },
      { label: "Docs", to: "/docs" },
      { label: "Contact", to: "/contact" },
    ],
  },
  {
    title: "Trust",
    links: [
      { label: "Security", to: "/security" },
      { label: "History", to: "/history" },
      { label: "Settings", to: "/settings" },
      { label: "Account", to: "/account" },
    ],
  },
];

export function Layout() {
  const [dark, setDark] = useState(() => document.documentElement.classList.contains("dark"));

  useEffect(() => {
    document.documentElement.classList.toggle("dark", dark);
    try {
      localStorage.setItem("chemvault_lab_theme", dark ? "dark" : "light");
    } catch {
      // Still allow a temporary theme for this visit.
    }
  }, [dark]);

  return (
    <div className="app-shell">
      <a href="#lab-main" className="skip-link">Skip to content</a>
      <header className="site-header">
        <div className="site-container nav-shell">
          {createElement("cv-products", { site: "lab" })}
          <nav className="site-nav" aria-label="Primary navigation">
            <NavLink to="/" end>
              Overview
            </NavLink>
            <NavLink to="/dashboard">
              Dashboard
            </NavLink>
            <NavLink to="/analyse">
              Analyse
            </NavLink>
            <NavLink to="/documents">
              Documents
            </NavLink>
            <NavLink to="/exports">
              Exports
            </NavLink>
            <NavLink to="/settings">
              Settings
            </NavLink>
          </nav>

          <div className="nav-actions">
            {createElement("cv-tools", { site: "lab", "help-only": "" })}
            <button className="icon-button" aria-pressed={dark} type="button" onClick={() => setDark((value) => !value)} aria-label="Toggle color mode">
              {dark ? <Sun size={18} /> : <Moon size={18} />}
            </button>
            <LoginPanel />
          </div>
        </div>
      </header>

      <main id="lab-main" tabIndex={-1}>
        <Outlet />
      </main>

      <footer className="site-footer">
        <div className="site-container footer-shell">
          <div className="footer-main">
            <div className="footer-brand-block">
              <NavLink to="/" className="footer-brand">
                <span className="footer-brand-mark">
                  <img src="/cv/mark.svg" alt="" />
                </span>
                <span>
                  <strong>ChemVault Lab</strong>
                  <small>Notebook extraction workspace</small>
                </span>
              </NavLink>
              <p>
                Convert lab notebooks, handouts, and instrument tables into structured Excel, JSON, Markdown, and LaTeX
                outputs for review.
              </p>
              <a href="https://docs.chemvault.science/manual/lab/" data-cv-link="docs" data-cv-path="/manual/lab/">Lab manual</a>
            </div>

            <nav className="footer-link-groups" aria-label="Footer navigation">
              {footerGroups.map((group) => (
                <div className="footer-column" key={group.title}>
                  <span className="footer-heading">{group.title}</span>
                  {group.links.map((link) => (
                    <NavLink to={link.to} key={link.to}>
                      {link.label}
                    </NavLink>
                  ))}
                </div>
              ))}
            </nav>
          </div>

          <div className="footer-bottom">
            <p>© {new Date().getFullYear()} ChemVault Lab. All rights reserved.</p>
            <div className="footer-bottom-meta">
              <span>AI outputs require user verification</span>
            </div>
          </div>
        </div>
      </footer>
    </div>
  );
}
