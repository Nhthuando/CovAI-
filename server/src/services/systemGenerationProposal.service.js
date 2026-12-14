import { measureSystemPlanCoverage } from '../../../shared/systemTestPlan.js';
import { canApplySystemDraftRun } from '../../../shared/systemCaseCoverage.js';
import { assertSystemSuiteStorage, systemSuiteError } from './systemSuiteAvailability.service.js';
import { requireFullStackMode } from './systemExecutionPolicy.service.js';
import fsSync from 'node:fs';
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import prisma from '../config/prisma.js';
import { resolveSnapshotAccess } from './projectAccess.service.js';
import { projectEditableWorkspaceRoot } from './projectFileVersion.service.js';
import { withPreparedProjectWorkspace } from './projectWorkspacePreparation.service.js';
import { stagePreparedPublication } from './projectOperationWorkspace.service.js';
import { captureSystemSuiteManifest, suiteDigest } from './systemSuiteManifest.service.js';
import { commitSystemSuiteVersion } from './systemSuiteVersion.service.js';
import { generateColdStartSystemTests, verifyAndRepairSystemDraft } from './verifiedSystemGeneration.service.js';
import { generationCoverageGaps } from './systemGenerationCoverage.service.js';
import { containedPath, resolveSystemRepositoryRoot } from './fullSystemConfig.service.js';
import { syncSystemScenarioCatalog, updateScenarioDraft } from './systemScenarioCatalog.service.js';
import { validateGeneratedTestCode } from '../validators/aiTestCode.validator.js';
import { extractSystemTestBlocks } from '../utils/testBlockExtractor.js';
import { validateFullSystemTest, validateFullSystemTestFile } from './systemTestEvidence.service.js';
import { redactSystemTestSecrets } from './systemTestSecrets.service.js';
import { ServiceError } from '../utils/serviceError.js';
import { SYSTEM_PROMPT_VERSION } from './systemTestPrompt.service.js';
import { currentAiJobBudget, createAiJobBudget, withAiJobBudget } from './aiJobBudget.service.js';
import { generateText } from './gemini.service.js';
import { withGeminiChannel } from './geminiTokenTracker.service.js';
import { ensureFullSystemSetup } from './fullSystemSetup.service.js';
import { inspectSystemSetup } from './systemSetupPreflight.service.js';
import { startFullSystem } from './fullSystemLifecycle.service.js';
import { captureLivePageSnapshots } from './livePageSnapshot.service.js';
import { createAssessmentWorkspace } from './systemAssessmentWorkspace.service.js';
import { discoverSystemAssessment } from './systemAssessmentDiscovery.service.js';
import { prepareSystemCoverage } from './systemCoverageInstrumentation.service.js';
import { collectSystemCoverage, readRuntimeCoverage } from './systemCoverageCollector.service.js';
import { calculateSystemCoverage } from './systemCoverageEngine.service.js';
import { runSystemTests } from './systemTestRunner.service.js';
import { collectSystemGenerationContext } from './systemGenerationContext.service.js';
import { redactDeep } from './systemTestSecrets.service.js';
import { invalidateCoverageCache } from '../controllers/coverage.controller.js';
import { clearAppliedSystemGenerationTask, enqueueSystemGenerationTask, startSystemGenerationTask } from './systemGenerationTask.service.js';

export const systemDraftModuleExtension = code => {
    const source = String(code || '');
    const usesEsm = /^\s*(?:import\s[^;]*from\s*['"]|import\s*['"]|export\s)/m.test(source);
    const usesCjs = /\brequire\s*\(\s*['"]/.test(source) || /\bmodule\.exports\b/.test(source);
    return usesCjs && !usesEsm ? 'cjs' : 'mjs';
};

export const saveSystemGenerationDraft = async (tx, data) => {
    const { snapshotId } = data;
    const candidates = await tx.aiTest.findMany({
        where: { snapshotId, status: 'DRAFT', metaJson: { contains: 'SYSTEM_GENERATION_DRAFT' } },
        select: { id: true, metaJson: true },
    });
    const draftIds = candidates.filter(({ metaJson }) => {
        try {
            return JSON.parse(metaJson)?.kind === 'SYSTEM_GENERATION_DRAFT';
        } catch {
            return false;
        }
    }).map(({ id }) => id);
    if (draftIds.length) {
        await tx.aiTest.updateMany({
            where: { snapshotId, status: 'DRAFT', id: { in: draftIds } },
            data: { status: 'SUPERSEDED' },
        });
    }
    return tx.aiTest.create({ data });
};

const positiveEnvNumber = (name, fallback) => {
    const value = Number.parseInt(process.env[name] || '', 10);
    return Number.isFinite(value) && value > 0 ? value : fallback;
};

export const createSystemGenerationDraft = async ({signal=AbortSignal.timeout(20*60*1000),onProgress=()=>{},...options}) => {
    const fastGeneration = options.fastGeneration ?? String(process.env.COVAI_FAST_SCENARIO_GENERATION ?? 'false').toLowerCase() === 'true';
    const isFastFrontendDraft = fastGeneration && String(options.executionMode || 'frontend').toLowerCase() !== 'full';
    const deadlineAt = Date.now() + (isFastFrontendDraft
        ? positiveEnvNumber('SYSTEM_FAST_GENERATION_TIMEOUT_MS', 6 * 60 * 1000)
        : 15 * 60 * 1000);
    const createDraft = () => prepareSystemGenerationDraft({...options,fastGeneration,signal,deadlineAt,onProgress});
    return currentAiJobBudget() ? createDraft() : withAiJobBudget(createAiJobBudget({
        maxRequests: isFastFrontendDraft ? positiveEnvNumber('SYSTEM_FAST_AI_MAX_REQUESTS', 24) : 48,
        signal,
    }),createDraft);
};

const findFillableSystemDraft = async (db, snapshotId, draftId) => {
    const draft = await db.aiTest.findFirst({where:{id:draftId,snapshotId}});
    if (!draft) throw new ServiceError('Generation draft not found',404);
    const meta = JSON.parse(draft.metaJson || '{}');
    if (meta.kind !== 'SYSTEM_GENERATION_DRAFT' || draft.status !== 'DRAFT' || meta.applied) {
        throw new ServiceError('This proposal is no longer a generation draft',409);
    }
    requireFullStackMode(meta.executionMode);
    const items = (meta.testPlan?.items || []).filter(({status}) => status === 'MISSING');
    if (!items.length) throw new ServiceError('Nothing to fill',409);
    return {draft,meta,missingPlan:{...meta.testPlan,items}};
};

const assertCurrentSystemDraft = (meta, project, baseline, revision) => {
    if (project.workspaceRevision !== meta.workspaceRevision ||
        (revision?.id || null) !== meta.requirementRevisionId ||
        baseline.sourceHash !== meta.sourceHash || baseline.suiteHash !== meta.suiteHash) {
        throw new ServiceError('Workspace or requirements changed after generation. Generate a new draft.',409);
    }
};

export const startFillMissingSystemDraft = async ({snapshotId,draftId,userId,db=prisma,dependencies={}}) => {
    const {snapshot,project} = await resolveSnapshotAccess({snapshotId,userId,capability:'evidence.approve',db});
    await resolveSnapshotAccess({snapshotId,userId,capability:'ai.use',db});
    const {meta} = await findFillableSystemDraft(db,snapshotId,draftId);
    const baseline = await captureSystemSuiteManifest({rootDir:projectEditableWorkspaceRoot(snapshot)});
    const revision = await db.systemRequirementRevision.findFirst({where:{snapshotId,status:'CONFIRMED'},orderBy:{revisionNumber:'desc'}});
    assertCurrentSystemDraft(meta,project,baseline,revision);
    if (dependencies.generate || dependencies.setup || dependencies.verify) {
        return startSystemGenerationTask({
            snapshotId,
            framework: meta.framework,
            run: ({ signal, onProgress }) => createSystemGenerationDraft({
                snapshotId, draftId, userId, db, dependencies, signal, onProgress,
                framework: meta.framework, executionMode: meta.executionMode, model: meta.model, targetRoutes: meta.targetRoutes,
                // Filling a verified draft changes an existing suite; always
                // rerun setup/verification so the merged result is trustworthy.
                fastGeneration: false,
            }),
        });
    }
    return enqueueSystemGenerationTask({
        snapshotId,
        projectId: snapshot.projectId,
        userId,
        framework:meta.framework,
        draftId,
        executionMode:meta.executionMode,
        model:meta.model,
        targetRoutes:meta.targetRoutes,
    });
};

const prepareSystemGenerationDraft = async ({snapshotId,draftId,userId,framework,targetRoutes,executionMode,model,fastGeneration=false,signal,deadlineAt,onProgress=()=>{},db=prisma,dependencies={}}) => {
    executionMode=requireFullStackMode(executionMode);
    if(signal?.aborted)throw new ServiceError('Generation canceled',409);
    const {snapshot,project} = await resolveSnapshotAccess({snapshotId,userId,capability:'ai.use',db});
    try { assertSystemSuiteStorage(db);await db.systemSuiteState.findUnique({where:{snapshotId}}); }
    catch(error) {throw systemSuiteError(error);}
    const baseline = await captureSystemSuiteManifest({rootDir:projectEditableWorkspaceRoot(snapshot)});
    const revision = await db.systemRequirementRevision.findFirst({where:{snapshotId,status:'CONFIRMED'},orderBy:{revisionNumber:'desc'}});
    const fill = draftId ? await findFillableSystemDraft(db,snapshotId,draftId) : null;
    if (fill) assertCurrentSystemDraft(fill.meta,project,baseline,revision);
    const previousSetup = fill?.meta.setupChanges || [];
    let draft;
    await withPreparedProjectWorkspace({projectId:snapshot.projectId,snapshotId,userId,capability:'ai.use',expectedWorkspaceRevision:project.workspaceRevision,type:'AI_SYSTEM_DRAFT',publish:false,input:{framework,targetRoutes,executionMode,model:model||null,...(draftId && {draftId})}},async context=>{
        const rootDir = resolveSystemRepositoryRoot(path.join(context.rootDir,context.analysisRelative));
        const coverageGaps = await generationCoverageGaps({ db, snapshotId, rootDir, framework, executionMode });
        for (const {path:setupPath,content} of previousSetup) {
            const file = containedPath(context.rootDir,setupPath);
            await fs.mkdir(path.dirname(file),{recursive:true});
            await fs.writeFile(file,content);
        }
        const configNames = framework==='cypress'?['cypress.config.js','cypress.config.ts','cypress.config.mjs','cypress.config.cjs']:['playwright.config.js','playwright.config.ts','playwright.config.mjs','playwright.config.cjs'];
        const existing = new Set();
        for(const name of configNames)try{await fs.access(path.join(rootDir,name));existing.add(name);}catch(error){if(error.code!=='ENOENT')throw error;}
        let systemConfigExisted=true;
        try{await fs.access(path.join(rootDir,'.covai/system-test.json'));}catch(error){if(error.code!=='ENOENT')throw error;systemConfigExisted=false;}
        const provider = dependencies.generateText || dependencies.generate;
        const aiGenerate = provider
            ? (model ? (prompt, instruction, config) => provider(prompt, model, instruction, config) : provider)
            : (model ? (prompt, instruction, config) => withGeminiChannel("E2E_TEST", () => generateText(prompt, model, instruction, config)) : ((...args) => withGeminiChannel("E2E_TEST", () => generateText(...args))));
        signal?.throwIfAborted();
        onProgress({stage:'PREPARING',message:'Preparing your project',percent:5});
        // Fast generation skips starting the application and live verification,
        // but it must not skip preparing the real-backend execution contract. The generated
        // draft and its apply/run flow both depend on .covai/system-test.json.
        let setup = null;
        let setupWarning = null;
        if (executionMode === 'full') {
            try {
                setup = await (dependencies.setup || ensureFullSystemSetup)({ rootDir, model, dependencies: { generate: aiGenerate } });
            } catch (error) {
                // Running the draft prepares the setup again and reports what is missing, so a fast draft can go on without it.
                if (!fastGeneration || signal?.aborted) throw error;
                setupWarning = error.message;
                console.warn(`[systemGeneration] Setup was not prepared before drafting: ${error.message}`);
            }
        }
        signal?.throwIfAborted();
        let stack;
        let stackError;
        let generated;
        let verification;
        try {
            if(!fastGeneration && executionMode==='full' && framework!=='cypress' && !dependencies.run){
                onProgress({stage:'PREPARING',message:'Starting your app',percent:8});
                try {
                    stack = await startFullSystem({
                        rootDir,jobId:null,signal,
                        onProgress: (_percent, message) => onProgress({stage:'PREPARING',message,percent:8}),
                    });
                } catch(error) {
                    if(signal?.aborted) throw error;
                    stackError = error;
                }
            }
            const reportDrafting = () => onProgress({stage:'DRAFTING',message:'Writing test scenarios with AI',percent:15});
            if(!stack) reportDrafting();
            const generate = dependencies.generate || generateColdStartSystemTests;
            const liveSnapshotCache = new Map();
            let detectedExternalServices = [];
            if (!fastGeneration && executionMode === 'full' && !dependencies.run) {
                try {
                    const setupInspection = await inspectSystemSetup({
                        rootDir,
                        workspaceRevision: project.workspaceRevision || 0,
                        dependencies: { checkDocker: async () => ({ status: 'NOT_CHECKED', required: false }) },
                    });
                    detectedExternalServices = setupInspection?.externalServices || [];
                } catch (inspectErr) {
                    console.warn('[systemGenerationProposal] Setup external service inspection skipped:', inspectErr?.message || inspectErr);
                }
            }
            const generationOptions = {
                rootDir,framework,targetRoutes,executionMode,model,signal,deadlineAt,coverageGaps,requirements:revision?.contentJson||null,
                fastGeneration,
                planChunkSize: 6,
                dependencies:{generate:dependencies.generateText,collect:dependencies.collect},
                ...(fill && {
                    missingPlan:fill.missingPlan,
                    baseDraft:{code:fill.draft.content,generationMetadata:{scenarios:fill.meta.scenarios || [],metadataStatus:fill.meta.metadataStatus}},
                }),
                onProgress: (_percent, message, { chunk } = {}) => {
                    if (chunk) onProgress({stage:'DRAFTING',message,percent:15});
                },
                captureLiveSnapshots: stack ? async routes => {
                    const cacheKey = JSON.stringify(routes || []);
                    if (liveSnapshotCache.has(cacheKey)) return liveSnapshotCache.get(cacheKey);
                    onProgress({stage:'PREPARING',message:"Reading your app's pages",percent:12});
                    const snapshots = await captureLivePageSnapshots({rootDir,stack,routes,signal});
                    liveSnapshotCache.set(cacheKey, snapshots);
                    reportDrafting();
                    return snapshots;
                } : undefined,
            };
            generated = await generate(generationOptions);
            // Final pruning can reopen cases after the model's repair rounds.
            // Reuse the validated suite and cached snapshots in one single parallel wave before verifying.
            const remaining = generated.testPlan?.items?.filter(item => item.status === 'MISSING') || [];
            const usage = currentAiJobBudget()?.snapshot();
            const reserve = !fastGeneration && executionMode === 'full' && framework !== 'cypress' ? 6 : 0;
            if (!fill && remaining.length && generated.code &&
                remaining.every(item => !/quota|rate limit/i.test(item.reason || '')) &&
                Date.now() + (reserve ? 180000 : 60000) < deadlineAt &&
                (!usage || usage.requests + reserve < usage.maxRequests)) {
                signal.throwIfAborted();
                await onProgress({stage:'DRAFTING',message:`Completing ${remaining.length} remaining test cases`,percent:20});
                try {
                    const extra = await generate({
                        ...generationOptions,
                        planChunkSize: 4,
                        maxFollowUpRounds: 0,
                        missingPlan: {...generated.testPlan, items:remaining, total:remaining.length, covered:0},
                        baseDraft: {code:generated.code, generationMetadata:generated.generationMetadata},
                    });
                    const additions = new Map(extra.testPlan.items.filter(item => item.status === 'COVERED').map(item => [item.id,item]));
                    const items = generated.testPlan.items.map(item =>
                        item.status === 'MISSING' ? additions.get(item.id) || item : item);
                    if (additions.size) generated = {
                        ...generated, code:extra.code, scenarioCount:extra.scenarioCount, generationMetadata:extra.generationMetadata,
                        testPlan:{...generated.testPlan,items,covered:items.filter(item => item.status === 'COVERED').length},
                    };
                } catch (error) {
                    signal.throwIfAborted();
                    console.warn('[systemGenerationProposal] Could not complete the plan:',redactSystemTestSecrets(error.message));
                }
            }
            verification = !fastGeneration && executionMode==='full' && framework!=='cypress'
                ? await (dependencies.verify || verifyAndRepairSystemDraft)({
                    rootDir,code:generated.code,generate:aiGenerate,signal,deadlineAt,stack,stackError,
                    externalServices: detectedExternalServices,
                    dependencies:{run:dependencies.run},
                    ...(fill && {preserveTitles:new Set(extractSystemTestBlocks(fill.draft.content).map(({title})=>title))}),
                    onProgress: (message, meta = {}) => onProgress({
                        stage: meta.stage || 'VERIFYING',
                        attempt: meta.attempt,
                        message,
                        percent: meta.stage === 'REPAIRING' ? 30 + (meta.attempt || 1) * 20 + 10 : 30 + ((meta.attempt || 1) - 1) * 20,
                    }),
                })
                : {code:generated.code,verificationStatus:'NOT_VERIFIED',droppedScenarios:[]};
        } finally {
            try {
                await stack?.cleanup();
            } catch(error) {
                console.warn(redactSystemTestSecrets(`[systemGenerationProposal] Draft stack cleanup failed: ${error.message}`));
            }
        }
    const {code,verificationStatus,droppedScenarios,verificationError,externalRequirements} = verification;
        if(verificationStatus==='FAILED'){
            const error = new ServiceError('None of the generated tests passed on your app. Generate again — each draft is different.',422);
            error.code = 'NO_PASSING_SCENARIOS';
            error.details = {droppedScenarios: droppedScenarios.slice(0,5).map(({title,error})=>({
                title: redactSystemTestSecrets(title),
                reason: redactSystemTestSecrets(String(error||'').split(/\r?\n/,1)[0]).slice(0,200),
            }))};
            console.warn('[systemGenerationProposal] No scenario passed:', redactSystemTestSecrets(JSON.stringify(error.details)));
            throw error;
        }
        const droppedTitles = new Set(droppedScenarios.map(({title})=>title));
        const survivingBlocks = extractSystemTestBlocks(code);
        let testPlan = null;
        if (generated.testPlan) {
            const survivingCoveredIds = new Set(
                measureSystemPlanCoverage({ code, plan: generated.testPlan }).covered,
            );
            const updatedItems = generated.testPlan.items.map(item => {
                if (item.status !== 'COVERED' || !droppedTitles.has(item.testTitle)) return item;
                if (survivingCoveredIds.has(item.id)) {
                    return { ...item, status: 'COVERED' };
                }
                const {error} = droppedScenarios.find(({title}) => title === item.testTitle);
                const reason = redactSystemTestSecrets(String(error||'').split(/\r?\n/,1)[0]).slice(0,200);
                return {...item,status:'FAILED',reason};
            });
            const updatedById = new Map(updatedItems.map(item => [item.id,item]));
            const items = fill ? fill.meta.testPlan.items.map(item =>
                item.status === 'MISSING' ? updatedById.get(item.id) || item : item) : updatedItems;
            testPlan = {...(fill?.meta.testPlan || generated.testPlan),items,covered:items.filter(item => item.status === 'COVERED').length};
        }
        const scenarios = (generated.generationMetadata?.scenarios||[])
            .filter(({title})=>!droppedTitles.has(title))
            .map(s => {
                if (fastGeneration || executionMode !== 'full' || framework === 'cypress') return s;
                const matchedOutcome = (verification.outcomes || []).find(o => o?.title === s.title);
                return {
                    ...s,
                    status: matchedOutcome?.status === 'passed' || verificationStatus === 'VERIFIED' || verificationStatus === 'PARTIAL'
                        ? 'PASSED'
                        : s.status || 'NOT_RUN',
                    ...(matchedOutcome?.durationMs != null ? { durationMs: Number(matchedOutcome.durationMs) } : {}),
                };
            });
        const scenarioCount = survivingBlocks.length > 0
            ? survivingBlocks.length
            : Math.max(0, (generated.scenarioCount || 0) - droppedTitles.size);
        const filePath = framework==='cypress'?`cypress/e2e/covai-${suiteDigest(code).slice(0,12)}.cy.js`:`tests/e2e/covai-${suiteDigest(code).slice(0,12)}.spec.${systemDraftModuleExtension(code)}`;
        if(signal?.aborted)throw new ServiceError('Generation canceled',409);

        // Measure real runtime coverage in Full mode when the verified draft has surviving passing scenarios
        let measuredDraftCoverage = null;
        let measuredSystemData = null;
        let measuredDurationMs = Number(verification.durationMs || 0);
        if (
            !fastGeneration &&
            executionMode === 'full' &&
            framework !== 'cypress' &&
            !dependencies.run &&
            survivingBlocks.length > 0 &&
            ['VERIFIED', 'PARTIAL', 'NEEDS_EXTERNAL_CONFIG'].includes(verificationStatus) &&
            Date.now() + 45_000 < deadlineAt
        ) {
            let measurementWorkspace = null;
            let measurementTempSpecDir = null;
            try {
                onProgress({ stage: 'MEASURING', message: 'Measuring verified coverage', percent: 88 });
                measurementWorkspace = createAssessmentWorkspace({ rootDir });
                measurementWorkspace.originalRoot = rootDir;
                let discoveredScope = null;
                try {
                    discoveredScope = discoverSystemAssessment({
                        rootDir,
                        runner: 'playwright',
                        executionMode: 'full',
                    })?.coverageScope;
                } catch {
                    discoveredScope = {
                        frontend: { root: '.', sourceDirectory: fsSync.existsSync(path.join(rootDir, 'src')) ? 'src' : '.' },
                        backend: { root: '.', sourceDirectory: fsSync.existsSync(path.join(rootDir, 'src')) ? 'src' : '.' },
                    };
                }
                const measurementId = crypto.randomUUID();
                const measurementPreparation = prepareSystemCoverage({
                    workspace: measurementWorkspace,
                    coverageScope: discoveredScope,
                    measurementId,
                });
                measurementTempSpecDir = fsSync.mkdtempSync(path.join(measurementWorkspace.rootDir, '.covai-measure-'));
                const tempSpecFile = path.join(
                    measurementTempSpecDir,
                    `verified.spec.${systemDraftModuleExtension(code)}`,
                );
                await fs.writeFile(tempSpecFile, code, 'utf8');
                const measureStart = Date.now();
                const execResult = await runSystemTests({
                    jobId: null,
                    rootDir: measurementWorkspace.rootDir,
                    executionMode: 'full',
                    measurementPreparation,
                    signal,
                    execution: {
                        runner: 'playwright',
                        rootDir: measurementWorkspace.rootDir,
                        testDirectory: 'tests/system',
                        testFile: tempSpecFile,
                    },
                });
                measuredDurationMs = Math.max(measuredDurationMs, Date.now() - measureStart);
                const runtimeArtifacts = readRuntimeCoverage(measurementPreparation);
                measuredSystemData = collectSystemCoverage({
                    preparation: measurementPreparation,
                    runtimeArtifacts,
                });
                let harvestedContext = {};
                try { harvestedContext = collectSystemGenerationContext(rootDir); } catch (_) {}
                measuredDraftCoverage = calculateSystemCoverage({
                    rootDir,
                    coverageDir: execResult?.coverageDir || null,
                    scenarios: survivingBlocks.map(b => ({ title: b.title, status: 'passed' })),
                    testFiles: [filePath],
                    harvestedContext,
                    measurement: measuredSystemData,
                });
            } catch (covMeasureErr) {
                signal?.throwIfAborted?.();
                console.warn('[systemGenerationProposal] Draft coverage measurement skipped:', covMeasureErr?.message || covMeasureErr);
            } finally {
                try { if (measurementTempSpecDir) fsSync.rmSync(measurementTempSpecDir, { recursive: true, force: true }); } catch {}
                try { measurementWorkspace?.release?.(); } catch {}
            }
        }
        const setupChanges = [...previousSetup];
        if(setup?.generated && setup.config?.database?.initSql === '.covai/generated-schema.sql')setupChanges.push({path:path.relative(context.rootDir,path.join(rootDir,setup.config.database.initSql)).replaceAll('\\','/'),content:await fs.readFile(path.join(rootDir,setup.config.database.initSql),'utf8'),beforeHash:null});
        if (executionMode === 'full' && !systemConfigExisted) {
            const systemConfigPath = path.join(rootDir, '.covai/system-test.json');
            try {
                await fs.access(systemConfigPath);
                setupChanges.push({
                    path: path.relative(context.rootDir, systemConfigPath).replaceAll('\\', '/'),
                    content: await fs.readFile(systemConfigPath, 'utf8'),
                    beforeHash: null,
                });
            } catch (error) {
                // A fast draft is still useful when setup failed: running it prepares the setup again.
                if (!setupWarning || error.code !== 'ENOENT') {
                    const setupError = new ServiceError(
                        'System Test setup completed without producing .covai/system-test.json. Retry generation or configure the real-backend test setup before generating System Tests.',
                        500,
                        'SYSTEM_SETUP_NOT_READY',
                    );
                    setupError.cause = error;
                    throw setupError;
                }
            }
        }
        if(generated.configCreated && !existing.has(generated.configPath)) setupChanges.push({path:path.relative(context.rootDir,path.join(rootDir,generated.configPath)).replaceAll('\\','/'),content:await fs.readFile(path.join(rootDir,generated.configPath),'utf8'),beforeHash:null});
        const relative = path.relative(context.rootDir,path.join(rootDir,filePath)).replaceAll('\\','/');
    const retainedFailures = fill?.meta.droppedScenarios || [];
    const requirementsById = new Map((fill?.meta.externalRequirements || []).map(item => [item.id,item]));
    for (const item of externalRequirements || []) {
        const previous = requirementsById.get(item.id);
        requirementsById.set(item.id,previous ? {
            ...item,
            scenarios:[...new Set([...previous.scenarios,...item.scenarios])],
            variables:[...new Set([...previous.variables,...item.variables])],
        } : item);
    }
    const allExternalRequirements = [...requirementsById.values()];
    const resolvedVerificationStatus = allExternalRequirements.length
        ? 'NEEDS_EXTERNAL_CONFIG'
        : verificationStatus === 'VERIFIED' && retainedFailures.length
            ? 'PARTIAL'
            : verificationStatus;
    const isFullVerifiedRun = !fastGeneration && executionMode === 'full' && framework !== 'cypress' && survivingBlocks.length > 0 && ['VERIFIED', 'PARTIAL', 'NEEDS_EXTERNAL_CONFIG'].includes(resolvedVerificationStatus);
    const verifiedOutcomes = verification.outcomes || survivingBlocks.map(b => ({ title: b.title, status: 'passed', durationMs: 0 }));
    const verifiedPassedCount = survivingBlocks.length > 0
        ? survivingBlocks.length
        : verifiedOutcomes.filter(o => o.status === 'passed').length;
    const verifiedFailedCount = [...retainedFailures, ...droppedScenarios].length;
    const runtimeVerification = isFullVerifiedRun ? {
        status: verifiedFailedCount > 0 ? 'PARTIAL' : 'PASSED',
        sourceHash: baseline.sourceHash,
        suiteHash: baseline.suiteHash,
        workspaceRevision: project.workspaceRevision,
        requirementRevisionId: revision?.id || null,
        passedTests: verifiedPassedCount,
        failedTests: verifiedFailedCount,
        durationMs: measuredDurationMs,
        ...(measuredDraftCoverage?.summary ? { coverage: measuredDraftCoverage.summary } : {}),
        completedAt: new Date().toISOString(),
    } : undefined;
    const meta = {kind:'SYSTEM_GENERATION_DRAFT',framework,executionMode,generationMode:fastGeneration ? 'FAST_DRAFT' : 'VERIFIED',promptVersion:SYSTEM_PROMPT_VERSION,model:model||null,targetRoutes,contextHash:generated.contextHash||null,attempts:generated.generationAttempts||null,testDesign:generated.testDesign||null,testPlan,liveSnapshotCount:generated.liveSnapshotCount||0,aiUsage:currentAiJobBudget()?.snapshot()||null,sourceHash:baseline.sourceHash,suiteHash:baseline.suiteHash,workspaceRevision:project.workspaceRevision,setupChanges,scenarioCount,scenarios,metadataStatus:generated.generationMetadata?.metadataStatus||'CODE_ONLY',requirementRevisionId:revision?.id||null,applied:false,verificationStatus:resolvedVerificationStatus,droppedScenarios:[...retainedFailures,...droppedScenarios],verificationError,externalRequirements:allExternalRequirements,...(runtimeVerification ? { runtimeVerification } : {})};
        onProgress({stage:'SAVING',message:'Saving the draft',percent:92});
        await stagePreparedPublication(async tx=>{
            signal?.throwIfAborted();
            if (fill) {
                const latestRevision = await tx.systemRequirementRevision.findFirst({where:{snapshotId,status:'CONFIRMED'},orderBy:{revisionNumber:'desc'}});
                assertCurrentSystemDraft(fill.meta,project,baseline,latestRevision);
                const {count} = await tx.aiTest.updateMany({
                    where:{id:draftId,snapshotId,status:'DRAFT',metaJson:fill.draft.metaJson},
                    data:{status:'SUPERSEDED'},
                });
                if (!count) throw new ServiceError('This proposal is no longer a generation draft',409);
            }
            draft=await saveSystemGenerationDraft(tx,{projectId:snapshot.projectId,snapshotId,filePath:relative,content:code,status:'DRAFT',mode:framework==='cypress'?'CYPRESS_E2E':'PLAYWRIGHT_E2E',metaJson:JSON.stringify(meta)});
            if (isFullVerifiedRun && typeof tx.testRun?.create === 'function') {
                const covSummary = measuredDraftCoverage?.summary || null;
                const runNow = new Date();
                const runId = crypto.randomUUID();
                await tx.testRun.create({
                    data: {
                        id: runId,
                        snapshotId,
                        type: 'PLAYWRIGHT',
                        executionMode,
                        totalTests: verifiedPassedCount,
                        passedTests: verifiedPassedCount,
                        failedTests: 0,
                        flakyTests: 0,
                        skippedTests: 0,
                        durationMs: measuredDurationMs,
                        status: 'PASSED',
                        startedAt: new Date(runNow.getTime() - measuredDurationMs),
                        finishedAt: runNow,
                        coverageLinesPct: covSummary?.linesPct ?? null,
                        coverageBranchesPct: covSummary?.branchesPct ?? null,
                        coverageStatementsPct: covSummary?.statementsPct ?? null,
                        coverageFunctionsPct: covSummary?.functionsPct ?? null,
                        ...(measuredSystemData ? { systemMeasurement: redactDeep(measuredSystemData) } : {}),
                    },
                    select: { id: true },
                });
                if (typeof tx.testScenario?.createMany === 'function') {
                    const scenarioRows = survivingBlocks.map(b => {
                        const out = verifiedOutcomes.find(o => o?.title === b.title);
                        return {
                            id: crypto.randomUUID(),
                            testRunId: runId,
                            title: b.title,
                            suiteName: relative,
                            status: 'passed',
                            durationMs: out?.durationMs ?? null,
                            failureMessages: [],
                            testFile: relative,
                            coverageLinesPct: measuredDraftCoverage?.scenarioContributions?.[b.title]?.linesPct ?? null,
                            coverageBranchesPct: measuredDraftCoverage?.scenarioContributions?.[b.title]?.branchesPct ?? null,
                        };
                    });
                    if (scenarioRows.length > 0) {
                        await tx.testScenario.createMany({ data: scenarioRows });
                    }
                }
            }
        });
        if (isFullVerifiedRun) {
            try { invalidateCoverageCache(snapshotId); } catch (_) {}
        }
    });
    if(!draft)throw new ServiceError('The generated draft could not be saved. Retry generation.',500);
    const meta = JSON.parse(draft.metaJson);
    return {aiTestId:draft.id,filePath:draft.filePath,code:draft.content,candidateHash:suiteDigest(draft.content),...meta,verificationStatus:meta.verificationStatus||'NOT_VERIFIED',state:'DRAFT'};
};

export const latestSystemGenerationDraft = async ({snapshotId,userId,db=prisma}) => {
    await resolveSnapshotAccess({snapshotId,userId,capability:'project.read',db});
    const candidates=await db.aiTest.findMany({where:{snapshotId,status:'DRAFT',metaJson:{contains:'SYSTEM_GENERATION_DRAFT'}},orderBy:{createdAt:'desc'},take:20});
    for(const draft of candidates){
        const meta=JSON.parse(draft.metaJson);
        if(meta.kind==='SYSTEM_GENERATION_DRAFT' && ['frontend','full'].includes(meta.executionMode))return {aiTestId:draft.id,filePath:draft.filePath,code:draft.content,candidateHash:suiteDigest(draft.content),...meta,stale:false,verificationStatus:meta.verificationStatus||'NOT_VERIFIED',state:'DRAFT'};
    }
    return null;
};

export const listSystemTestPlans = async ({ snapshotId, userId, db = prisma }) => {
    await resolveSnapshotAccess({ snapshotId, userId, capability: 'project.read', db });
    const rows = await db.aiTest.findMany({
        where: { snapshotId, status: { in: ['DRAFT', 'APPLIED'] }, metaJson: { contains: 'SYSTEM_GENERATION_DRAFT' } },
        orderBy: { createdAt: 'desc' },
        select: { filePath: true, status: true, createdAt: true, metaJson: true },
    });
    const plansByFile = new Map();
    for (const { filePath, status, createdAt, metaJson } of rows) {
        if (!filePath || plansByFile.has(filePath)) continue;
        let meta;
        try {
            meta = JSON.parse(metaJson);
        } catch {
            continue;
        }
        if (meta?.kind !== 'SYSTEM_GENERATION_DRAFT') continue;
        const { testPlan } = meta;
        if (!Array.isArray(testPlan?.items) || !testPlan.items.length) continue;
        plansByFile.set(filePath, { filePath, status, createdAt, testPlan });
    }
    return [...plansByFile.values()];
};

export const applySystemGenerationDraft = async ({snapshotId,draftId,userId,input,db=prisma}) => {
    const {snapshot,project} = await resolveSnapshotAccess({snapshotId,userId,capability:'evidence.approve',db});
    const draft = await db.aiTest.findFirst({where:{id:draftId,snapshotId}});
    if(!draft)throw new ServiceError('Generation draft not found',404);
    const meta = JSON.parse(draft.metaJson||'{}');
    if(meta.kind!=='SYSTEM_GENERATION_DRAFT')throw new ServiceError('This draft is not a System Test proposal',409);
    requireFullStackMode(meta.executionMode);
    if(input.expectedCandidateHash!==suiteDigest(draft.content)||!input.reviewed)throw new ServiceError('Review the exact generated tests before applying',409);
    if(meta.applied)return {aiTestId:draft.id,versionId:meta.versionId,reused:true};
    if(draft.status!=='DRAFT')throw new ServiceError('This proposal is no longer a generation draft',409);
    const runtimeVerification = meta.runtimeVerification || null;
    // A failing scenario can be the suite doing its job (it found a bug in the app), so the draft
    // must have run and proved some scenarios, not all of them. The counts stay in runtimeVerification.
    if(meta.generationMode === 'FAST_DRAFT' && !input.autoApply && !canApplySystemDraftRun(runtimeVerification)) {
        throw new ServiceError('Run the generated System Test draft before applying it. At least one scenario must pass.',409);
    }
    const verifiedWorkspaceRevision = runtimeVerification?.workspaceRevision ?? meta.workspaceRevision;
    if(project.workspaceRevision!==verifiedWorkspaceRevision)throw new ServiceError('Workspace changed after the last successful draft run. Run the draft again.',409);
    if(meta.setupChanges.length && !input.approveSharedSetup)throw new ServiceError('Review and approve shared test configuration separately',409);
    const latestRevision=await db.systemRequirementRevision.findFirst({where:{snapshotId,status:'CONFIRMED'},orderBy:{revisionNumber:'desc'}});
    const verifiedRequirementRevisionId = runtimeVerification?.requirementRevisionId ?? meta.requirementRevisionId;
    if((latestRevision?.id||null)!==verifiedRequirementRevisionId)throw new ServiceError('Confirmed requirements changed after the last successful draft run. Run the draft again.',409);
    validateGeneratedTestCode(draft.content);
    if(meta.executionMode==='full')validateFullSystemTest(draft.content);
    const baseline = await captureSystemSuiteManifest({rootDir:projectEditableWorkspaceRoot(snapshot)});
    const state=await db.systemSuiteState.findUnique({where:{snapshotId}});
    const head=state?.headVersionId?await db.systemSuiteVersion.findUnique({where:{id:state.headVersionId}}):null;
    if(head && head.suiteHash!==baseline.suiteHash)throw new ServiceError('Record your current test changes before applying another draft.',409);
    const verifiedSourceHash = runtimeVerification?.sourceHash ?? meta.sourceHash;
    const verifiedSuiteHash = runtimeVerification?.suiteHash ?? meta.suiteHash;
    if(baseline.sourceHash!==verifiedSourceHash||baseline.suiteHash!==verifiedSuiteHash)throw new ServiceError('Source or tests changed after the last successful draft run. Run the draft again.',409);
    let version;
    const result = await withPreparedProjectWorkspace({projectId:snapshot.projectId,snapshotId,userId,capability:'evidence.approve',expectedWorkspaceRevision:verifiedWorkspaceRevision,type:'SYSTEM_TEST_GENERATION_APPLY',input:{draftId,expectedCandidateHash:input.expectedCandidateHash}},async context=>{
        const target = containedPath(context.rootDir,draft.filePath);
        const targetDir = path.dirname(target);
        await fs.mkdir(targetDir,{recursive:true});
        // Replace any previously generated covai-*.spec.* / covai-*.cy.* files in the same directory
        // so repeated generations never accumulate duplicate AI spec files (user-written specs stay untouched).
        const targetBase = path.basename(target);
        if (/^covai-[a-f0-9]+\.(?:spec|cy)\.[cm]?[jt]sx?$/i.test(targetBase)) {
            const entries = await fs.readdir(targetDir, { withFileTypes: true }).catch(() => []);
            for (const entry of entries) {
                if (
                    entry.isFile() &&
                    entry.name !== targetBase &&
                    /^covai-[a-f0-9]+\.(?:spec|cy)\.[cm]?[jt]sx?$/i.test(entry.name)
                ) {
                    await fs.unlink(path.join(targetDir, entry.name)).catch((unlinkErr) => {
                        console.warn(`[systemGenerationProposal] Could not remove previous AI spec ${entry.name}:`, unlinkErr?.message || unlinkErr);
                    });
                }
            }
        }
        try{await fs.writeFile(target,draft.content,{flag:'wx'});}catch(error){if(error.code==='EEXIST')throw new ServiceError('Generated test path already exists. Generate a new draft.',409);throw error;}
        for(const setup of meta.setupChanges){const file=containedPath(context.rootDir,setup.path);await fs.mkdir(path.dirname(file),{recursive:true});await fs.writeFile(file,setup.content);}
        const repoRoot = resolveSystemRepositoryRoot(path.join(context.rootDir,context.analysisRelative));
        if(meta.executionMode==='full')validateFullSystemTestFile({filePath:target,rootDir:repoRoot});
        const capture = await captureSystemSuiteManifest({rootDir:context.rootDir});
        await stagePreparedPublication(async tx=>{
            const current = await tx.aiTest.findFirst({where:{id:draftId,snapshotId,status:'DRAFT'}});
            if(!current)throw new ServiceError('This proposal is no longer a generation draft',409);
            const catalog=await syncSystemScenarioCatalog({client:tx,snapshotId,rootDir:repoRoot});
            for(const row of meta.scenarios||[]) {
                const scenario=catalog.scenarios.find(item=>item.title===row.title && item.filePath===path.relative(repoRoot,target).replaceAll('\\','/'));
                if(scenario)await updateScenarioDraft({client:tx,snapshotId,scenarioId:scenario.id,input:{title:scenario.title,flow:row.actions,inputs:[...row.preconditions,...row.inputs],expected:row.expected,criterionIds:row.criterionIds,expectedScenarioHash:scenario.scenarioHash}});
            }
            version = await commitSystemSuiteVersion({tx,snapshotId,capture,baseline,userId,requestId:`generation-${draftId}`,provenance:{draftId,promptVersion:meta.promptVersion,model:meta.model,verificationStatus:meta.verificationStatus||'NOT_VERIFIED',sharedSetupPaths:meta.setupChanges.map(file=>file.path)}});
            await tx.aiTest.update({where:{id:draftId},data:{status:'APPLIED',metaJson:JSON.stringify({...meta,applied:true,versionId:version.id})}});
        });
        return {};
    });
    clearAppliedSystemGenerationTask(snapshotId,draftId);
    return {...result,aiTestId:draftId,versionId:version.id,applied:true};
};

/**
 * Removes selected scenario titles from an unapplied System Test AI generation draft.
 * If no scenarios remain in the draft, marks the draft SUPERSEDED.
 */
export const removeSystemDraftScenarios = async ({
    snapshotId,
    draftId,
    userId,
    titles = [],
    db = prisma,
}) => {
    await resolveSnapshotAccess({ snapshotId, userId, capability: 'files.write', db });
    const draft = await db.aiTest.findFirst({ where: { id: draftId, snapshotId } });
    if (!draft) throw new ServiceError('Generation draft not found', 404);

    let meta = {};
    try {
        meta = JSON.parse(draft.metaJson || '{}');
    } catch {
        meta = {};
    }
    if (meta.kind !== 'SYSTEM_GENERATION_DRAFT' || draft.status !== 'DRAFT' || meta.applied) {
        throw new ServiceError('This proposal is no longer an active generation draft', 409);
    }

    const titleSet = new Set(
        (Array.isArray(titles) ? titles : [])
            .map((t) => String(t || '').trim().toLowerCase())
            .filter(Boolean),
    );
    if (titleSet.size === 0) {
        return {
            aiTestId: draft.id,
            deletedCount: 0,
            remainingCount: Array.isArray(meta.scenarios) ? meta.scenarios.length : 0,
            superseded: false,
        };
    }

    const originalContent = String(draft.content || '');
    const blocks = extractSystemTestBlocks(originalContent);
    const matchingBlocks = blocks
        .filter((b) => titleSet.has(String(b.title || '').trim().toLowerCase()))
        .sort((a, b) => b.start - a.start);

    let nextContent = originalContent;
    for (const block of matchingBlocks) {
        let start = block.start;
        let end = block.end;
        while (start > 0 && (nextContent[start - 1] === ' ' || nextContent[start - 1] === '\t')) {
            start--;
        }
        while (end < nextContent.length && (nextContent[end] === '\r' || nextContent[end] === '\n')) {
            end++;
            if (nextContent[end - 1] === '\n') break;
        }
        nextContent = nextContent.slice(0, start) + nextContent.slice(end);
    }
    nextContent = nextContent.replace(/\n{3,}/g, '\n\n');

    const remainingBlocks = extractSystemTestBlocks(nextContent);
    const nextScenarios = Array.isArray(meta.scenarios)
        ? meta.scenarios.filter((s) => !titleSet.has(String(s?.title || s?.name || '').trim().toLowerCase()))
        : [];
    const remainingCount = remainingBlocks.length > 0 ? remainingBlocks.length : nextScenarios.length;
    const deletedCount = matchingBlocks.length || (Array.isArray(meta.scenarios) ? meta.scenarios.length - nextScenarios.length : 0);

    const nextTestPlan = meta.testPlan && Array.isArray(meta.testPlan.items)
        ? {
            ...meta.testPlan,
            items: meta.testPlan.items.filter(
                (item) => !titleSet.has(String(item?.testTitle || item?.title || '').trim().toLowerCase()),
            ),
        }
        : meta.testPlan;

    const nextMeta = {
        ...meta,
        scenarios: nextScenarios,
        scenarioCount: remainingCount,
        ...(nextTestPlan ? { testPlan: nextTestPlan } : {}),
    };

    const superseded = remainingCount === 0;
    await db.aiTest.update({
        where: { id: draft.id },
        data: {
            content: nextContent,
            status: superseded ? 'SUPERSEDED' : 'DRAFT',
            metaJson: JSON.stringify(nextMeta),
        },
    });

    if (superseded) {
        clearAppliedSystemGenerationTask(snapshotId, draft.id);
    }

    // Clean up executed TestScenario rows belonging to an unapplied covai-* AI draft file
    // so previously run draft scenarios do not linger in the UI after deletion.
    const rawTitles = (Array.isArray(titles) ? titles : [])
        .map((t) => String(t || '').trim())
        .filter(Boolean);
    const draftBaseName = path.basename(String(draft.filePath || ''));
    if (
        rawTitles.length > 0 &&
        /^covai-[a-f0-9]+\.(?:spec|cy)\.[cm]?[jt]sx?$/i.test(draftBaseName) &&
        typeof db.testScenario?.deleteMany === 'function'
    ) {
        await db.testScenario
            .deleteMany({
                where: {
                    title: { in: rawTitles },
                    testFile: { endsWith: draftBaseName },
                    testRun: { snapshotId },
                },
            })
            .catch((err) => {
                console.warn(
                    '[removeSystemDraftScenarios] TestScenario cleanup warning:',
                    err?.message || err,
                );
            });
    }

    return {
        aiTestId: draft.id,
        deletedCount,
        remainingCount,
        superseded,
    };
};
