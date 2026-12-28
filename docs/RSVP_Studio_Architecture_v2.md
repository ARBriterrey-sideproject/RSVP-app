# RSVP Studio — Product & Technical Architecture Reference

**Status:** Working architecture reference  
**Primary product:** RSVP Studio  
**Future direction:** Reusable multi-product Studio platform

---

## 1. Product Vision

RSVP Studio is a vertical application builder for event experiences such as weddings, milestone birthdays, corporate events, reunions, private celebrations, and other structured RSVP-based events.

The intended experience is similar to **Canva + an AI website/application builder**, but constrained to a well-defined RSVP product system.

Customers should be able to create polished event experiences without writing code, while advanced users can extend the available component library.

RSVP Studio should not generate a completely independent application for every event. The preferred model is a **multi-tenant platform** where event configuration and content are stored as structured data and rendered by a shared application.

---

## 2. Long-Term Studio Direction

Although RSVP is the first product, the underlying Studio should be designed so that it can later support other configurable applications.

```text
Shared Studio Platform
        │
        ├── RSVP Studio
        ├── Gym Studio
        ├── Other future product modules
        └── Product-specific extensions
```

This means RSVP Studio should be treated as the **first vertical implementation of a reusable Studio architecture**, rather than a permanently isolated editor.

The MVP must still remain RSVP-focused. The broader Studio platform is a future direction, but several architectural choices should be made now to avoid having to rebuild the editor later.

### Core reusable Studio primitives

The shared Studio layer should eventually provide:

- Workspace / tenant management
- Visual editor shell
- Schema-driven configuration
- Component registry
- Theme system
- Media manager
- Form/configuration builder
- AI-assisted composition
- Versioning
- Preview/publish workflow
- Role and permission model
- Audit history
- Product module/plugin registry

Each product can then add its own domain-specific schema, components, validation, and publishing logic.

---

## 3. Creation Modes

### 3.1 Templates

Users can begin with event-specific templates such as:

- Wedding
- Milestone birthday
- Corporate gala
- Reunion
- Private celebration

Templates provide a complete starting structure but remain editable.

### 3.2 Visual Studio

A Canva-like editor lets users:

- Add, remove, and reorder sections
- Select component variants
- Change typography and visual themes
- Upload images and media
- Configure animations
- Edit event content
- Configure RSVP questions and guest flows

### 3.3 AI Creation

A user can describe the event conversationally.

Example:

> Create an elegant three-day wedding RSVP for 350 guests with a traditional but minimal visual style.

The AI converts the request into the platform's structured schema and selects components from the approved library.

The AI should primarily **compose approved components**, not generate unrestricted production code.

---

## 4. Component System

Typical RSVP components may include:

- Hero
- Host/couple profiles
- Event schedule
- Venue and maps
- Countdown
- Photo/video gallery
- RSVP form
- Plus-one management
- Meal/dietary preferences
- Song requests
- Accommodation information
- Dress code
- Gift registry
- Announcements
- QR/check-in modules

Recommended rendering model:

```text
Event Data
   ↓
Page / Section Schema
   ↓
Component Registry
   ↓
Renderer
```

A page schema should reference component IDs, component versions, variants, properties, content, theme tokens, and layout configuration.

It should not normally contain arbitrary executable code.

---

## 5. User-Created Components

RSVP Studio should support extension when the built-in library is insufficient.

```text
User request
   ↓
Agent workspace / branch
   ↓
Generate component
   ↓
Lint
   ↓
Type-check
   ↓
Test
   ↓
Build
   ↓
Preview deployment
   ↓
Approval
   ↓
Component registry
```

Validated components can optionally be promoted into the shared component library.

Untrusted user-generated code should be sandboxed and should never receive unrestricted production credentials.

---

## 6. Multi-Tenant Architecture

```text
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

One application serves many events.

Do **not** create a separate Git repository and Vercel project for every event unless a future isolation requirement specifically demands it.

---

## 7. URL and Domain Model

Every published event can receive a default platform address:

```text
event-name.rsvpstudio.com
```

Alternatively:

```text
rsvpstudio.com/event-name
```

Premium/custom-domain users can connect domains such as:

```text
ananya-arjun.com
```

Conceptual resolution flow:

```text
Request hostname
   ↓
Domain mapping
   ↓
Tenant / Event ID
   ↓
Event schema
   ↓
Renderer
```

---

## 8. Vercel Deployment Model

The platform can be hosted as a single Next.js application on Vercel.

```text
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

Custom domains can be attached programmatically to the shared platform project.

Domain ownership and DNS verification should be surfaced inside RSVP Studio, while TLS/certificate provisioning is handled by the hosting layer after configuration succeeds.

---

## 9. API + CLI Hybrid Strategy

### Product Runtime → API / SDK

Use the Vercel API or SDK for customer-facing operations such as:

- Add a custom domain
- Inspect domain configuration
- Check verification status
- Retrieve required DNS configuration
- Remove or change domain mappings
- Read deployment/project state when required

The product should **not shell out to the Vercel CLI for ordinary customer operations**.

### Coding Agent → CLI

The agent toolchain can include:

- Git
- GitHub CLI
- Vercel CLI
- npm/pnpm
- linting tools
- testing tools

Example validation sequence:

```bash
npm run lint
npm run typecheck
npm run test
npm run build

vercel pull --yes
vercel build
vercel deploy --prebuilt
```

### GitHub Actions → CLI

CI can use the Vercel CLI for reproducible build and preview checks.

> **API/SDK for the product; CLI for agents and CI.**

---

## 10. Suggested Agent Workflow

```text
User / Developer Request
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
Human / Policy Approval
        │
        ▼
Merge
        │
        ▼
Production Deployment
```

---

## 11. Publishing Flow

A normal event should not require a code deployment.

```text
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

A deployment is required only when the shared platform code or component library itself changes.

---

## 12. Custom-Domain Flow

```text
Customer selects "Connect Domain"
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

---

## 13. Data Model — Initial Direction

Core entities could include:

- `users`
- `organizations`
- `workspaces`
- `events`
- `event_pages`
- `event_sections`
- `themes`
- `component_definitions`
- `component_versions`
- `domains`
- `guests`
- `guest_groups`
- `rsvp_responses`
- `event_sessions`
- `media`
- `audit_logs`

An event record should identify its owner, workspace, slug, publishing status, active schema version, active theme, and domain mappings.

---

## 14. Guest Management

The host dashboard can evolve beyond a basic RSVP form:

- Guest database
- Invite groups/families
- RSVP status
- Per-session attendance
- Plus-ones
- Dietary requirements
- Custom questions
- Reminder state
- CSV import/export
- Analytics
- QR/event check-in

This turns RSVP Studio from a website generator into an event-experience platform.

---

## 15. Commercial Model

### Basic

- Platform subdomain
- Standard templates/components
- Core RSVP management

### Premium Event

- Custom domain
- Premium components/themes
- AI creation credits
- Advanced guest management
- Enhanced media/analytics

### Planner / Professional

- Multiple active events
- Reusable brand/template kits
- Team access
- Client management
- Advanced exports/integrations
- Higher limits

---

## 16. Security Boundaries

1. Event configuration is data, not executable code.
2. AI-generated layouts should default to approved components.
3. Newly generated executable components must pass CI before entering the registry.
4. User-generated code should be sandboxed.
5. Production Vercel/API credentials must never be exposed to browser clients or generated components.
6. Domain operations should occur through authenticated server-side endpoints.
7. Tenant resolution and database authorization must prevent cross-event data access.
8. Guest and RSVP information should be treated as private event data.

---

## 17. Reusable Studio Architecture

Separate the platform into two layers.

### Shared Studio Core

Responsibilities:

- Editor shell
- Authentication and workspace management
- Theme editor
- Media library
- Component/plugin registry
- Schema/version management
- Preview environment
- AI composition layer
- Role/permission model
- Audit history
- Publishing orchestration

### Product Modules

Each product defines:

- Domain schema
- Product-specific components
- Validation
- Business rules
- Preview renderer
- Publishing behavior
- Product-specific integrations

```text
                   ┌────────────────────────┐
                   │      Studio Core       │
                   │ editor • AI • themes   │
                   │ media • versions • RBAC│
                   └────────────┬───────────┘
                                │
             ┌──────────────────┼──────────────────┐
             │                  │                  │
             ▼                  ▼                  ▼
      ┌────────────┐     ┌────────────┐     ┌────────────┐
      │ RSVP Module│     │ Gym Module │     │ Future App │
      └────────────┘     └────────────┘     └────────────┘
```

This should be treated as a **future architectural target**, not a requirement to generalize everything during the first RSVP MVP.

---

## 18. Future Gym Studio Module

The gym-management application currently in development is a strong candidate for the second Studio module.

A future **Gym Studio** could allow gym owners/admins to configure their application without requiring code changes for ordinary customization.

Potential configurable areas include:

- Gym branding
- Logo and theme
- Membership plans
- Plan durations
- Discounts
- Joining-date rules
- Freeze rules
- Attendance settings
- Entry/exit tracking
- Manual check-in behavior
- Trainer profiles
- Primary trainer configuration
- Trainer-member assignment
- Exercise library
- Trainer-created/custom exercise names
- Workout templates
- Member profile fields
- Goals
- Relevant health/fitness profile fields
- Trainer confirmation rules
- Notification settings
- Dashboard modules

Example flow:

```text
Create Gym Workspace
   ↓
Select Gym Product Module
   ↓
Configure branding
   ↓
Configure memberships
   ↓
Configure attendance rules
   ↓
Configure trainers/exercise library
   ↓
Preview
   ↓
Publish
```

The important idea is that RSVP and Gym Studio should share editor infrastructure while retaining independent domain models.

---

## 19. What Should Be Shared vs Product-Specific

### Shared

- Studio shell
- Component/plugin registry mechanism
- Themes
- Media
- AI interface
- Workspaces
- Roles
- Preview/publish workflow
- Version history
- Audit
- Reusable form/editor primitives

### RSVP-specific

- Events
- Guests
- RSVP responses
- Venues
- Event schedules
- Plus-ones
- Dietary preferences
- Invitation pages
- Event-specific domains

### Gym-specific

- Members
- Membership plans
- Trainers
- Attendance
- Exercises
- Workout plans
- Fitness goals
- Check-in rules

---

## 20. Recommended Initial Build Order

### RSVP-first build

1. Define the event/page/component JSON schema.
2. Build the component registry and renderer.
3. Convert the existing wedding RSVP app into the first reusable template.
4. Add multi-tenant event routing.
5. Build the visual editor around schema operations.
6. Add AI → schema/component composition.
7. Add platform subdomains.
8. Add custom-domain API integration.
9. Add GitHub/Vercel CLI CI for platform changes.
10. Add the sandboxed custom-component agent workflow.
11. Add component promotion/versioning.
12. Expand RSVP beyond weddings.

### After RSVP architecture stabilizes

13. Extract reusable Studio primitives.
14. Define a product-module contract.
15. Create shared workspace/theme/media/versioning services.
16. Build Gym Studio as the second product module.
17. Validate whether the Studio abstraction is genuinely reusable before onboarding additional applications.

---

## 21. Core Architectural Principle

```text
CUSTOMER EXPERIENCE
Canva-like editor + AI builder + product dashboard
                    │
                    ▼
SHARED STUDIO MODEL
Editor primitives + schemas + component registry
                    │
                    ▼
PRODUCT MODULE
RSVP schema / Gym schema / future product schema
                    │
                    ▼
RUNTIME
Shared renderer + tenant/domain resolution
                    │
                    ▼
OPERATIONS
API for product runtime operations
CLI for agents and CI
```

> **Build RSVP Studio as the first product, but design the Studio core so it can later become a reusable application-configuration platform.**

The gym application is a particularly strong future addition because much of its customer-specific behavior can naturally be represented as structured configuration rather than custom code.

---

## 22. Biometric / Face-Search Isolation (decision recorded 13 Dec 2026)

**Pilot decision:** for the first wedding (Amruta & Shubham, Gopalpur, Dec 2026) an "event" means *the whole wedding*, so face search uses **one Rekognition collection for that wedding**. Guests' selfies are matched against every approved photo from all ceremonies of that one wedding. This is acceptable for the pilot because there is only one event and no other tenant's faces share the collection.

**Rule for the Studio (not yet built): one event = one collection, always.**

1. **Isolation unit is the Studio event/tenant, never the ceremony and never the platform.** Every event gets its own Rekognition collection. A collection is never shared between events, tenants, or products.
2. **Collection naming is derived, not typed:** `{env}-{tenantId}-{eventId}` (the pilot's `rsvp-staging-faces` / `wedding-amrutashubham-2026` are the hand-named exceptions). The name comes from the event record, so a code path cannot pick another event's collection by accident.
3. **No cross-event facial search by default.** `findMyPhotos` resolves the collection from the caller's own event context server-side. It must never accept a collection id, tenant id, or event id from the client. A search spanning events would need an explicit, per-event opt-in by the host and fresh consent from the guest, and is out of scope.
4. **Least-privilege IAM per event.** The runtime identity is allowed only the actions the app uses (`IndexFaces`, `SearchFacesByImage`, `DeleteFaces`, `DescribeCollection`) on that event's collection ARN. `CreateCollection` / `DeleteCollection` stay with an admin identity and the provisioning pipeline. At Studio scale, prefer a role the platform assumes per event (scoped session policy) over long-lived access keys.
5. **Biometric consent is per event and versioned.** A guest consents separately for each event; consent text, version, timestamp and retention date are stored with the event. Search is refused without a current consent, and withdrawal deletes that guest's indexed faces. Nothing is indexed while the host's switch is off. The consent wording and any legal basis vary by jurisdiction (India DPDP Act for the pilot) and need review before onboarding hosts elsewhere.
6. **Retention is part of the event lifecycle.** Each event carries a `retainUntil` date. Publishing flow gains a teardown step: delete the collection (`DeleteCollection`), the face records in the database, and consent/search logs on that date, with a confirmation back to the host.
7. **Selfies are never stored**; they are used for a single search and discarded. Only approved photos are ever indexed.
8. **Region follows the host's data residency.** The pilot uses ap-southeast-2 on staging (collection region must match the IAM policy and `REKOGNITION_REGION`); production region is chosen per event and recorded on the event.
9. **Cost guard per event:** a budget alarm and per-hour search limits per guest, so one event cannot run up the shared bill.

**Where this plugs into the Studio model:** the event record (Section 13) gains `faceSearch: { enabled, collectionId, region, consentVersion, retainUntil }`. The product module for RSVP owns the schema and consent copy; the shared Studio core owns provisioning, IAM, teardown and audit history (Sections 11, 16 and 17).

**Open items for when a second event is onboarded:** automated collection provisioning in the publishing flow; per-event IAM role/session policy instead of one shared key; consent-copy localisation review; and whether hosts can choose "per ceremony" isolation inside an event (not needed for the pilot).
