/**
 * Single Source of Truth for CovAI subscription pricing tiers.
 * Shared across Landing Page (Pricing.jsx) and User Settings (Billing.jsx)
 * to prevent plan name, billing period, and price drift.
 */

export const PRICING_TRIAL_NOTE =
  "All paid plans include a 14-day free trial. No credit card required to get started.";

export const PRICING_PLANS = [
  {
    id: "community",
    name: "Community",
    monthlyPrice: "$0",
    annualPrice: "$0",
    period: "forever",
    desc: "AST and CFG coverage diagnostics for solo builders.",
    cta: "Create free workspace",
    ctaTo: "/register",
    featured: false,
    features: [
      "Up to 3 active repositories",
      "GitHub sync and zip upload",
      "3D & 2D Control Flow Graph viewer",
      "60 test generations / month",
      "Branch coverage reports",
    ],
    excluded: [
      "API contract matrix & Playwright E2E",
      "Mutation fault injection guard",
      "Self-hosted container runner pool",
    ],
  },
  {
    id: "pro",
    name: "Developer Pro",
    monthlyPrice: "$24",
    annualPrice: "$19",
    period: "/mo per seat",
    desc: "Full 3-tier synthesis, Docker runner, and multiplayer IDE.",
    cta: "Start 14-day trial",
    ctaTo: "/register",
    featured: true,
    badge: "Recommended",
    features: [
      "Unlimited repositories & monorepos",
      "Unit CFG, Supertest API, Playwright E2E",
      "Gemini 2.5 Pro test synthesis",
      "Docker container runner & auto-repair",
      "Mutation verification & PR gates",
      "Real-time Yjs multiplayer editor",
    ],
    excluded: ["Self-hosted VPC runner cluster"],
  },
  {
    id: "enterprise",
    name: "Enterprise",
    monthlyPrice: "Custom",
    annualPrice: "Custom",
    period: "annual",
    desc: "Private runners, custom model routing, and RBAC.",
    cta: "Contact sales",
    ctaTo: "/login",
    featured: false,
    features: [
      "Everything in Developer Pro",
      "Self-hosted Kubernetes runner fleet",
      "Custom model routing & internal specs",
      "RBAC permissions (Owner, Editor, Viewer)",
      "SAML 2.0 SSO & audit export",
      "Dedicated solutions architect",
    ],
    excluded: [],
  },
];

export function getPlanDisplayPrice(plan, annual = true) {
  if (!plan) return "$0";
  return annual ? plan.annualPrice : plan.monthlyPrice;
}
