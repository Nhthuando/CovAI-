# CovAI Architecture Diagram Pack v2

Bộ sơ đồ này được dựng lại từ implementation hiện tại trong repository CovAI. File Architecture Design DOCX được dùng làm tài liệu tham khảo; khi có khác biệt, code và cấu hình hiện tại được ưu tiên.

## Diagram set

| View | SVG | PlantUML source | Purpose |
| --- | --- | --- | --- |
| System context | [SVG](diagrams/covai-system-context-v2.svg) | [PUML](diagrams/covai-system-context-v2.puml) | External actors/systems around CovAI |
| Use case overview | [SVG](diagrams/covai-use-case-overview-v2.svg) | [PUML](diagrams/covai-use-case-overview-v2.puml) | System actors and major user-facing capabilities |
| System allocation | [SVG](diagrams/covai-system-allocation-v2.svg) | [PUML](diagrams/covai-system-allocation-v2.puml) | Logical deployment nodes and responsibilities |
| System design | [SVG](diagrams/covai-system-design-v2.svg) | [PUML](diagrams/covai-system-design-v2.puml) | Major runtime containers inside CovAI |
| Module view | [SVG](diagrams/covai-module-view-v2.svg) | [PUML](diagrams/covai-module-view-v2.puml) | Current client/server folder modules |
| C&C view | [SVG](diagrams/covai-cc-view-v2.svg) | [PUML](diagrams/covai-cc-view-v2.puml) | Runtime components and connectors |
| BFD | [SVG](diagrams/covai-bfd-v2.svg) | [PUML](diagrams/covai-bfd-v2.puml) | Business function decomposition |
| DFD Level 1 | [SVG](diagrams/covai-dfd-level1-v2.svg) | [PUML](diagrams/covai-dfd-level1-v2.puml) | Main processes and data stores |
| DFD Level 2 — Quality | [SVG](diagrams/covai-dfd-level2-quality-v2.svg) | [PUML](diagrams/covai-dfd-level2-quality-v2.puml) | Detailed software quality analysis flow |
| DFD Level 2 — Evaluation | [SVG](diagrams/covai-dfd-level2-evaluation-v2.svg) | [PUML](diagrams/covai-dfd-level2-evaluation-v2.puml) | Detailed chatbot evaluation flow |

## Corrections from the supplied DOCX

- 'Firebase Cloud Storage' is not the only storage topology. The code supports Firebase through 'server/src/config/firebase.js' and a validated local driver through 'server/src/config/localProjectStorage.js'; the diagrams therefore call it **Project artifact storage**.
- The backend runtime is 'server/index.js' plus 'server/src/routes', 'controllers', 'services', 'realtime', 'config', 'utils', 'validators', and 'middlewares'. The DOCX names 'routers', 'workers', and 'repositories' as if they were current top-level modules; those names are not the repository's current structure.
- BullMQ workers are initialized in-process by 'server/src/services/queue.service.js' when enabled. The view therefore shows **in-process workers**, not a guaranteed second server deployment.
- PostgreSQL is the durable system of record through Prisma. Redis is used for queueing, locks, cache, and coordination; it is not modeled as the primary business database.
- Docker execution is optional/configuration-dependent. 'dockerRunner.service.js' explicitly supports a host-shell fallback when Docker is unavailable, so the allocation and C&C views mark Docker as optional.
- Chatbot trustworthiness evaluation is an implemented subsystem with target adapters, knowledge/profile/scenario services, evidence, criteria, scoring, human review, and reports. It is represented as a first-class CovAI capability rather than an appendix to test generation.

## Rendering

SVG files are ready to insert into Word or slides. PlantUML sources are dependency-free and can be rendered with any local PlantUML installation. Keep the '-v2' suffix when replacing figures in the external report so the original repository assets remain recoverable.
