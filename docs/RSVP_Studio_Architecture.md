# RSVP Studio --- Product & Technical Architecture Reference

**Status:** Working architecture reference\
**Date:** 4 October 2026

## 1. Product Vision

RSVP Studio is a vertical application builder for event experiences:
weddings, milestone birthdays, corporate events, reunions, and similar
occasions.

The intended experience is closer to **Canva + an AI website builder**,
but constrained to an event-specific system. Customers should be able to
create polished RSVP experiences without writing code, while advanced
users can extend the available component library.

RSVP Studio should not generate a completely independent application for
every event. The preferred model is a **multi-tenant platform** where
event configuration and content are stored as structured data and
rendered by a shared application.

## 2. Creation Modes

### 2.1 Templates

Users can begin with event-specific templates such as:

-   Wedding
-   Milestone birthday
-   Corporate gala
-   Reunion
-   Private celebration

Templates provide a complete starting structure but remain editable.

### 2.2 Visual Studio

A Canva-like editor lets users:

-   Add, remove, and reorder sections
-   Select component variants
-   Change typography and visual themes
-   Upload images and media
-   Configure animations
-   Edit event content
-   Configure RSVP questions and guest flows

### 2.3 AI Creation

A user can describe the event conversationally. The AI converts that
request into the platform's structured schema and selects components
from the approved library.

Example:

> "Create an elegant three-day wedding RSVP for 350 guests with a
> traditional but minimal visual style."

The AI should primarily **compose approved components**, not generate
unrestricted production code.

## 3. Component System

Typical components may include:

-   Hero
-   Host/couple profiles
-   Event schedule
-   Venue and maps
-   Countdown
-   Photo/video gallery
-   RSVP form
-   Plus-one management
-   Meal/dietary preferences
-   Song requests
-   Accommodation information
-   Dress code
-   Gift registry
-   Announcements
-   QR/check-in modules

Recommended rendering model:

`Event Data → Page/Section Schema → Component Registry → Renderer`

A page schema might reference component IDs, variants, properties,
content, and theme tokens rather than containing arbitrary executable
code.

## 4. User-Created Components

RSVP Studio should support extension when the built-in library is
insufficient.

A user request for a new component should enter a controlled engineering
workflow rather than immediately modifying production:

`User request → Agent workspace/branch → Generate component → Lint → Type-check → Test → Build → Preview deployment → Approval → Component registry`

Validated components can optionally be promoted into the shared
component library, allowing the platform's capabilities to grow over
time.

Untrusted user-generated code should be sandboxed and should never
receive unrestricted production credentials.

## 5. Multi-Tenant Architecture

Recommended architecture:

``` text
                         ┌─────────────────────────┐
                         │       RSVP Studio       │
                         │    Next.js Platform     │
                         └────────────┬────────────┘
                                      │
                    hostname + event identifier
                                      │
                         ┌────────────▼────────────┐
                         │    Tenant Resolver      │
                         └────────────┬────────────┘
                                      │
                         ┌────────────▼────────────┐
                         │ Event / Tenant Database │
                         │ content • schema • theme│
                         │ guests • domain mapping │
                         └────────────┬────────────┘
                                      │
                         ┌────────────▼────────────┐
                         │ Component Renderer      │
                         └─────────────────────────┘
```

One application serves many events. Do **not** create a separate Git
repository and Vercel project for every wedding or event unless a future
isolation requirement specifically demands it.

## 6. URL and Domain Model

Every published event can receive a default platform address:

`event-name.rsvpstudio.com`

or, if path-based routing is preferred:

`rsvpstudio.com/event-name`

Premium/custom-domain users can connect addresses such as:

`ananya-arjun.com`

Conceptual resolution flow:

`Request hostname → Domain mapping → Tenant/Event ID → Event schema → Renderer`

This keeps deployment centralized while allowing each event to appear
independent.

## 7. Vercel Deployment Model

The platform can be hosted as a single Next.js application on Vercel.

Conceptually:

``` text
Private GitHub Organization Repository
                 │
                 ▼
          GitHub CI / PR
                 │
                 ▼
       Vercel Preview Deployment
                 │
          tests / approval
                 │
                 ▼
        Production Deployment
                 │
                 ▼
       RSVP Studio Multi-Tenant App
```

Custom domains can be attached programmatically to the shared platform
project. Domain ownership/DNS verification should be surfaced inside
RSVP Studio, while TLS/certificate provisioning is handled by the
hosting layer after configuration succeeds.

## 8. API + CLI Hybrid Strategy

Use different interfaces for different responsibilities.

### Product Runtime → API/SDK

The RSVP Studio backend should use the Vercel API/SDK for
customer-facing operations such as:

-   Add a custom domain
-   Inspect domain configuration
-   Check verification status
-   Retrieve required DNS configuration
-   Remove/change domain mappings
-   Read deployment/project state when required

The application should **not shell out to the Vercel CLI for ordinary
customer operations**.

### Coding Agent → CLI

Coding agents benefit from CLI tools because commands provide
deterministic inputs, exit codes, logs, stdout/stderr, and
straightforward retry/inspection behavior.

The agent toolchain can include:

-   Git
-   GitHub CLI
-   Vercel CLI
-   npm/pnpm
-   linting and testing tools

Example validation sequence:

``` bash
npm run lint
npm run typecheck
npm run test
npm run build

vercel pull --yes
vercel build
vercel deploy --prebuilt
```

The exact commands should be adapted to the repository and CI
environment.

### GitHub Actions → CLI

CI can use the Vercel CLI for reproducible build and preview checks.

**Rule of thumb:**

> **API/SDK for the product; CLI for agents and CI.**

## 9. Suggested Agent Workflow

``` text
User/Developer Request
        │
        ▼
Coding Agent
        │
        ├── Modify code/component
        ├── Run lint
        ├── Run type checks
        ├── Run tests
        └── Run production build
        │
        ▼
Git Branch / Pull Request
        │
        ▼
GitHub Actions
        │
        ├── CI checks
        └── Vercel preview deployment
        │
        ▼
Preview URL + Validation
        │
        ▼
Human/Policy Approval
        │
        ▼
Merge
        │
        ▼
Production Deployment
```

The agent can inspect failed command output, repair the implementation,
and rerun checks before requesting approval.

## 10. Publishing Flow

A normal event should not require a code deployment.

``` text
Create Event
   ↓
Choose template / AI generation / visual editing
   ↓
Store event schema + content
   ↓
Publish
   ↓
event-name.rsvpstudio.com becomes available
```

Publishing is primarily a **data/configuration operation**.

A deployment is required only when the shared platform code or component
library itself changes.

## 11. Custom-Domain Flow

``` text
Customer selects “Connect Domain”
              ↓
Enters domain
              ↓
RSVP Studio backend calls hosting API
              ↓
Platform returns required DNS configuration
              ↓
RSVP Studio shows DNS instructions
              ↓
Customer updates DNS
              ↓
Backend checks verification
              ↓
Domain mapped to Event ID
              ↓
TLS enabled / domain active
```

This flow should be self-service.

## 12. Data Model --- Initial Direction

Core entities could include:

-   `users`
-   `organizations`
-   `events`
-   `event_pages`
-   `event_sections`
-   `themes`
-   `component_definitions`
-   `component_versions`
-   `domains`
-   `guests`
-   `guest_groups`
-   `rsvp_responses`
-   `event_sessions`
-   `media`
-   `audit_logs`

An event record should identify its owner, slug, publishing status,
active theme/schema version, and domain mappings.

## 13. Guest Management

The host dashboard can evolve beyond a basic RSVP form:

-   Guest database
-   Invite groups/families
-   RSVP status
-   Per-session attendance
-   Plus-ones
-   Dietary requirements
-   Custom questions
-   Reminder state
-   CSV export/import
-   Analytics
-   QR/event check-in

This turns RSVP Studio from a website generator into an event-experience
platform.

## 14. Commercial Model

Event-based pricing may fit better than a purely monthly subscription
because most customer events are temporary.

Possible packaging:

**Basic** - Platform subdomain - Standard templates/components - Core
RSVP management

**Premium Event** - Custom domain - Premium components/themes - AI
creation credits - Advanced guest management - Enhanced media/analytics

**Planner / Professional** - Multiple active events - Reusable
brand/template kits - Team access - Client management - Advanced
exports/integrations - Higher limits

The exact pricing should be validated separately against hosting costs
and customer demand.

## 15. Security Boundaries

Keep these boundaries explicit:

1.  Event configuration is data, not executable code.
2.  AI-generated layouts should default to approved components.
3.  Newly generated executable components must pass CI before entering
    the registry.
4.  User-generated code should be sandboxed.
5.  Production Vercel/API credentials must never be exposed to browser
    clients or generated components.
6.  Domain operations should occur through authenticated server-side
    endpoints.
7.  Tenant resolution and database authorization must prevent
    cross-event data access.
8.  Guest/RSVP information should be treated as private event data.

## 16. Recommended Initial Build Order

1.  Define the event/page/component JSON schema.
2.  Build the component registry and renderer.
3.  Convert the existing wedding RSVP app into the first reusable
    template.
4.  Add multi-tenant event routing.
5.  Build the visual editor around schema operations.
6.  Add AI → schema/component composition.
7.  Add platform subdomains.
8.  Add custom-domain API integration.
9.  Add GitHub/Vercel CLI CI for platform changes.
10. Add the sandboxed custom-component agent workflow.
11. Add component promotion/versioning.
12. Expand from weddings into birthdays and other event categories.

## 17. Core Architectural Principle

RSVP Studio should behave like a design/build environment to the
customer while remaining a controlled multi-tenant application
underneath.

The central separation is:

``` text
CUSTOMER EXPERIENCE
Canva-like editor + AI builder + event dashboard
                    │
                    ▼
PLATFORM MODEL
Structured event/page/component schema
                    │
                    ▼
RUNTIME
Shared Next.js renderer + tenant/domain resolution
                    │
                    ▼
OPERATIONS
Vercel API for product operations
Vercel/GitHub CLI for agents and CI
```

This gives users substantial creative control without requiring RSVP
Studio to deploy and maintain a completely independent codebase for
every event.
