import { editorEnabled } from '../../../shared/editorProtocol.js';
import { LIFECYCLE_MANAGE_CAPABILITY } from '../../../shared/portfolioGovernance.js';
import { editorSnapshotStatus, checkpointEditorDocuments } from '../services/projectEditorCheckpoint.service.js';
import { withEditorCheckpoint } from '../services/projectEditorRequestContext.service.js';
import {
    EDITOR_DOC_REVISION_SELECT,
    editorDocumentsFor,
} from '../services/projectEditorBridge.service.js';
import { runWithProjectRequestContext } from '../services/vcsRequestContext.service.js';
import prisma from "../config/prisma.js";
import { resolveProjectAccess, resolveSnapshotAccess } from "../services/projectAccess.service.js";
import { ServiceError } from "../utils/serviceError.js";

const readMethods = new Set(["GET", "HEAD"]);
const segment = value => {
    try { return decodeURIComponent(value || ""); }
    catch { throw new ServiceError("Invalid resource path", 400); }
};

const cleanId = (id) => {
    if (id === undefined || id === null) return undefined;
    if (typeof id === "object") {
        id = id.id || id.snapshotId || id.projectId || undefined;
        if (typeof id !== "string") return undefined;
    }
    if (typeof id !== "string") return undefined;
    const str = id.trim();
    if (!str || str === "undefined" || str === "null" || str === "[object Object]") return undefined;
    return str;
};
const sanitizeId = cleanId;

// This is the HTTP capability boundary, independent of controller implementations.
// Services still resolve resource ancestry and recheck final mutation authority.
export const projectEndpointRule = (family, method, path, input = {}) => {
    const parts = path.split("/").filter(Boolean).map(segment);
    const read = readMethods.has(method);
    let projectId = cleanId(input.projectId);
    let snapshotId = cleanId(input.snapshotId);
    let capability = read ? "project.read" : "tests.run";
    let aiTestId = undefined;
    if (family === "projects") {
        if (!parts.length || parts[0] === "validate-archive") return null;
        projectId = cleanId(parts[0]) || projectId;
        if (parts[1] === "snapshots" && parts[2]) snapshotId = cleanId(parts[2]) || snapshotId;
        // Coverage parsing receives snapshotId in the request body as data;
        // it is not a snapshot-scoped route resource. Let the controller
        // validate its type before the access middleware tries to resolve it.
        if (
            (parts[1] === "coverage" && parts[2] === "parse") ||
            (parts[1] === "coverage" && parts[2] === "functions" && parts[3] === "parse")
        ) snapshotId = undefined;
        if (parts[1] === "export") capability = "project.export";
        if (!read) {
            if (parts.length === 1 && method === "DELETE") capability = "project.delete";
            else if (/\/restore$/.test(path)) capability = "snapshot.restore";
            else if (parts[1] === "snapshots" && parts.length === 2 && method === "POST") capability = "vcs.local";
            else if (["upload-zip", "import-github", "snapshots"].includes(parts[1])) capability = "integrations.write";
            else if (["file-content", "files", "folders", "entries"].includes(parts[1])) capability = "files.write";
            else if (parts[1] === "status") capability = LIFECYCLE_MANAGE_CAPABILITY;
            else if (parts[1] === "warmup") capability = "project.read";
            else if (parts[1] === "ai-context") capability = parts[2] === "preview" ? "project.read" : method === "DELETE" && parts.length === 3 ? "chat.delete" : "memory.write";
            else if (parts[1] === "chat") capability = method === "DELETE" ? "chat.delete" : "chat.write";
            else if (parts[1] === "integration" && parts[2] === "install-dependencies") capability = "integrations.write";
            else if (/ai-|\/ai\//.test(path)) capability = "ai.use";
        }
    } else if (family === "coverage") {
        if (parts[0] === "project") {
            projectId = cleanId(parts[1]) || projectId;
            snapshotId = undefined;
        } else {
            snapshotId = cleanId(parts[0]) || snapshotId;
        }
        if (!read && /\/install-dependencies$/.test(path)) capability = "integrations.write";
        else if (!read && /\/apply-tests$/.test(path)) capability = "files.write";
        else if (!read && (/\/(approve|confirm|confirm-expected|review)(?:\/|$)/.test(path) || /\/system\/proposals\/[^/]+\/apply$/.test(path) || /\/system\/versions\/[^/]+\/restore$/.test(path) || /\/system\/generation-drafts\/[^/]+\/apply$/.test(path) || /\/system\/setup\/(?:apply|environment)$/.test(path) || (method === "POST" && /\/system\/versions$/.test(path)))) capability = "evidence.approve";
        else if (!read && /\/(apply|apply-suggestion|save-ai-test|materialize|env)(?:\/|$)/.test(path)) capability = "files.write";
        else if (!read && /generate|suggest|optimize|regenerate|improvements/.test(path)) capability = "ai.use";
        else if (method === "PUT" || method === "PATCH" || method === "DELETE") capability = "files.write";
    } else if (family === "code-hygiene") {
        if (parts[0] === "snapshot") snapshotId = cleanId(parts[1]) || snapshotId;
        else if (parts[0] === "project") projectId = cleanId(parts[1]) || projectId;
    } else if (family === "reports") {
        projectId = cleanId(parts[1]) || projectId;
        capability = "project.export";
    } else if (family === "cyclomatic") {
        if (parts[0] && parts[0] !== "calculate") snapshotId = cleanId(parts[0]) || snapshotId;
    } else if (family === "ai-tests" || family === "ai-suggestions") {
        if (family === "ai-suggestions" && parts[0] === "refresh") projectId = cleanId(parts[1]) || projectId;
        capability = read ? "project.read" : "ai.use";
    } else if (family === "git") {
        if (/^\/github\/pulls\/\d+\/remediation-preview$/.test(path)) capability = "ai.use";
        else if (read || (method === "POST" && path === "/command")) capability = "project.read";
        else if (path === "/ai-commit-message") capability = "ai.use";
        else if (
            /^\/(?:stage|unstage|stage-hunk|unstage-hunk|revert-hunk|discard|commit|undo-commit|gitignore|conflicts\/resolve)$/.test(path) ||
            (/^\/stashes(?:\/|$)/.test(path) && (method === "POST" || method === "DELETE"))
        ) {
            capability = "vcs.local";
        } else {
            capability = "integrations.write";
        }
    } else if (family === "snapshot-vcs") {
        const snapshotRootSegments = new Set([
            "status", "stage", "unstage", "discard", "diff-pair",
            "compare", "checkpoints", "branches", "tags", "ai-summary", "gc", "rollback",
        ]);
        const mountedWithParam = Boolean(cleanId(input.projectId)) && (!parts.length || snapshotRootSegments.has(parts[0]));
        const routeParts = mountedWithParam ? parts : parts.slice(1);
        if (!mountedWithParam) {
            projectId = cleanId(parts[0]) || projectId;
        }
        if (routeParts[0] === "checkpoints" && routeParts[1] && !["compare"].includes(routeParts[1])) {
            snapshotId = cleanId(routeParts[1]) || snapshotId;
        }
        const subPath = routeParts.length > 0 ? `/${routeParts.join("/")}` : "/";
        if (read) {
            capability = /\/export-zip$/.test(subPath) ? "project.export" : "project.read";
        } else if (subPath === "/ai-summary") {
            capability = "ai.use";
        } else if (
            subPath === "/stage" ||
            subPath === "/unstage" ||
            subPath === "/discard" ||
            (subPath === "/checkpoints" && method === "POST") ||
            (subPath === "/branches" && method === "POST") ||
            (/^\/checkpoints\/[^/]+$/.test(subPath) && method === "PATCH") ||
            (/^\/checkpoints\/[^/]+\/tags$/.test(subPath) && method === "POST") ||
            (/^\/checkpoints\/[^/]+\/restore-file$/.test(subPath) && method === "POST")
        ) {
            capability = "vcs.local";
        } else {
            capability = "snapshot.restore";
        }
    } else if (family === "github") { projectId = cleanId(parts[1]) || projectId; capability = "integrations.write"; }
    else if (family === "pipeline") { projectId = cleanId(parts[0]) || projectId; capability = "tests.run"; }
    else if (family === "upload") capability = "integrations.write";
    else if (family === "files") {
        if (!read && parts[0] === "ai-test-results") {
            capability = "tests.run";
            aiTestId = cleanId(input.aiTestId);
        } else {
            capability = read ? "project.read" : "files.write";
        }
    }
    else if (family === "security-scan") {
        const subRoutes = new Set(["run", "history", "rules", "export", "jobs"]);
        const mountedWithParam = Boolean(cleanId(input.projectId)) && (!parts.length || subRoutes.has(parts[0]));
        const routeParts = mountedWithParam ? parts : parts.slice(1);
        if (!mountedWithParam && parts.length && !subRoutes.has(parts[0])) {
            projectId = cleanId(parts[0]) || projectId;
        }
        snapshotId = cleanId(input.snapshotId);
        if (read) {
            capability = routeParts[0] === "export" ? "project.export" : "project.read";
        } else {
            capability = "tests.run";
        }
    } else if (family === "file-manager") {
        if (input.rootDir || input.filePath) throw new ServiceError("Use a project-relative path with projectId and snapshotId.", 400);
        capability = read || parts[0] === "read" ? "project.read" : "files.write";
    } else throw new ServiceError("Unknown project route family", 500);
    projectId = cleanId(projectId);
    snapshotId = cleanId(snapshotId);
    if (!projectId && !snapshotId && !aiTestId) throw new ServiceError("projectId or snapshotId is required", 400);
    for (const id of [projectId, snapshotId, aiTestId]) {
        if (id !== undefined && (typeof id !== "string" || !/^[\w-]{1,128}$/.test(id))) throw new ServiceError("Invalid resource identifier", 400);
    }
    return { projectId, snapshotId, ...(aiTestId ? { aiTestId } : {}), capability };
};

export const enforceProjectEndpointPolicy = (family, dependencies = {}) => async (req, res, next) => {
    try {
        if (!req.user?.id) throw new ServiceError("Authentication required", 401);
        const rule = projectEndpointRule(family, req.method, req.path, { ...(req.params || {}), ...req.query, ...req.body });
        if (!rule) return next();
        const db = dependencies.db || prisma;
        const projectAccess = dependencies.resolveProjectAccess || resolveProjectAccess;
        const snapshotAccess = dependencies.resolveSnapshotAccess || resolveSnapshotAccess;
        if (rule.snapshotId) {
            // The central resolver loads the snapshot with BOTH supplied IDs,
            // then checks membership against its stored projectId. Avoid a
            // redundant prefetch that can diverge from the actual resolver.
            req.projectAccess = await snapshotAccess({ ...rule, userId: req.user.id, db });
        } else if (rule.projectId) {
            req.projectAccess = await projectAccess({ ...rule, userId: req.user.id, db });
        } else if (rule.aiTestId) {
            const aiTest = typeof db?.aiTest?.findUnique === "function"
                ? await db.aiTest.findUnique({ where: { id: rule.aiTestId }, select: { projectId: true } })
                : null;
            if (!aiTest?.projectId) throw new ServiceError("AI Test not found", 404, "RESOURCE_NOT_FOUND");
            req.projectAccess = await projectAccess({ projectId: aiTest.projectId, capability: rule.capability, userId: req.user.id, db });
        } else {
            req.projectAccess = await projectAccess({ ...rule, userId: req.user.id, db });
        }
        if (req.projectAccess?.project?.id) {
            req.projectContext = {
                projectId: req.projectAccess.project.id,
                userId: req.user.id,
                user: req.user,
                project: req.projectAccess.project,
                role: req.projectAccess.role,
                disciplineRole: req.projectAccess.disciplineRole ?? null,
                capabilities: req.projectAccess.capabilities,
                activeSnapshot: req.projectAccess.snapshot || null,
                activeBranch: null,
            };
        }
        const continueWithContext = () =>
            req.projectContext
                ? runWithProjectRequestContext(req.projectContext, () => next())
                : next();
        if (editorEnabled() && !["GET", "HEAD"].includes(req.method)) {
            const projectId = req.projectAccess.project.id;
            const cleanReqPath = "/" + String(req.path || "").split("/").filter(Boolean).join("/");
            const skipDraftConflictCheck =
                (family === 'git' && ['/command', '/stage', '/unstage', '/fetch', '/remote-check'].includes(cleanReqPath)) ||
                (family === 'snapshot-vcs' && /^(?:\/[^/]+)?\/(?:stage|unstage)$/.test(cleanReqPath));
            if (
                !skipDraftConflictCheck &&
                (family === 'git' || family === 'snapshot-vcs' || /upload-zip|import-github|\/restore$|\/snapshots$/.test(req.path))
            ) {
                if (rule.capability !== 'ai.use') {
                    const rows = await editorDocumentsFor(db, { projectId, active: true }, EDITOR_DOC_REVISION_SELECT);
                    if (rows.some(row => row.revision !== row.checkpointRevision)) throw new ServiceError('Save shared changes before changing the workspace or Git state.',409,'EDITOR_DRAFT_CONFLICT');
                }
            }
            const isSecurityScanRun =
                family === 'security-scan' &&
                ['/', '/run'].includes(cleanReqPath);
            if (['tests.run', 'ai.use'].includes(rule.capability) && (isSecurityScanRun || /run|analysis|generate|suggest|optimize|improvements|mutations|assessments|calculate|refresh|cfg\/build/i.test(req.path))) {
                const snapshotId = req.projectAccess.snapshot?.id || (await db.projectSnapshot.findFirst({where:{projectId},orderBy:{createdAt:'desc'},select:{id:true}}))?.id;
                if (snapshotId) {
                    const state = await editorSnapshotStatus({projectId,snapshotId,userId:req.user.id,db});
                    const documents = state.documents.filter(doc=>doc.dirty);
                    const checkpoint = documents.length ? await checkpointEditorDocuments({projectId,snapshotId,userId:req.user.id,db,documents,expectedWorkspaceRevision:state.workspaceRevision}) : state;
                    return withEditorCheckpoint(checkpoint.workspaceRevision, continueWithContext);
                }
            }
        }
        return continueWithContext();
    } catch (error) {
        const message = error.statusCode ? error.message : "Project access could not be verified";
        return res.status(error.statusCode || 500).json({
            success: false,
            code: error.code || "PROJECT_POLICY_ERROR",
            message,
            // Preserve the error-shaped contract used by legacy file and
            // execution-result clients while keeping the standard message.
            error: message,
        });
    }
};
