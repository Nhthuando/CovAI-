import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {it,expect,jest,afterEach} from '@jest/globals';
import {inspectSystemSetup,systemSetupConfig,saveSystemTestEnvironment,importSystemTestEnvironment} from '../services/systemSetupPreflight.service.js';
import {readAssessmentTestEnvironment} from '../services/fullSystemRuntime.service.js';
import {__clearAllSystemTestSecretsForTest} from '../services/systemTestSecrets.service.js';
import {systemTestEnvironmentDirectory} from '../services/systemTestEnvironmentRoot.service.js';
import {createSystemSetupControllers} from '../controllers/systemSetup.controller.js';
import {buildAutomaticTestEnvironment} from '../services/fullSystemEnvironment.service.js';

afterEach(__clearAllSystemTestSecretsForTest);

const write=(root,name,content)=>{const file=path.join(root,name);fs.mkdirSync(path.dirname(file),{recursive:true});fs.writeFileSync(file,content);};
const fixture=()=>{
    const root=fs.mkdtempSync(path.join(os.tmpdir(),'covai-preflight-'));
    write(root,'client/package.json',JSON.stringify({scripts:{dev:'vite'},dependencies:{vite:'1'}}));
    write(root,'client/src/main.js','const analytics = import.meta.env.VITE_ANALYTICS_KEY;');
    write(root,'server/package.json',JSON.stringify({scripts:{start:'node index.js'},dependencies:{express:'1',stripe:'1',openai:'1'}}));
    write(root,'server/index.js',"import Stripe from 'stripe';import OpenAI from 'openai';const stripe=new Stripe(process.env.STRIPE_SECRET_KEY);app.get('/health',(req,res)=>res.send('ok'));app.post('/ai',()=>new OpenAI({apiKey:process.env.AI_API_KEY}));");
    return root;
};
const dependencies={checkDocker:async required=>({status:required?'AVAILABLE':'NOT_REQUIRED',required})};

it('explains missing setup and startup credentials, without treating lazy integrations as startup blockers',async()=>{
    const root=fixture();
    try {
        const result=await inspectSystemSetup({rootDir:root,dependencies});
        expect(result.ready).toBe(false);expect(result.candidateConfig.database).toBeNull();
        expect(result.environment.find(row=>row.name==='STRIPE_SECRET_KEY')).toMatchObject({status:'MISSING',required:true,envFile:'server/.env.test',service:'Stripe'});
        expect(result.environment.find(row=>row.name==='AI_API_KEY')).toMatchObject({status:'MAY_BE_NEEDED',required:false,service:'OpenAI'});
        expect(result.environment.find(row=>row.name==='VITE_ANALYTICS_KEY').envFile).toBe('client/.env.test');
        write(root,'.covai/system-test.json',JSON.stringify(result.candidateConfig));
        write(root,'server/.env','AI_API_KEY=production-value-not-for-tests');
        write(root,'server/.env.test','STRIPE_SECRET_KEY=private-test-value-not-for-response');
        const checked=await inspectSystemSetup({rootDir:root,dependencies});
        expect(checked.ready).toBe(true);
        expect(checked.environment.find(row=>row.name==='STRIPE_SECRET_KEY').status).toBe('PRESENT');
        expect(checked.environment.find(row=>row.name==='AI_API_KEY').status).toBe('MAY_BE_NEEDED');
        expect(JSON.stringify(checked)).not.toContain('private-test-value');expect(JSON.stringify(checked)).not.toContain('production-value');
    }finally{fs.rmSync(root,{recursive:true,force:true});}
});
it('infers unknown providers from route environment references',async()=>{
    const root=fixture();
    try {
        write(root,'server/index.js',[
            "const app = require('express')();",
            "app.get('/health', (_req, res) => res.send('ok'));",
            "app.post('/pay', (_req, res) => {",
            "    const apiKey = process.env.PAYOS_API_KEY;",
            "    const checksumKey = process.env.PAYOS_CHECKSUM_KEY;",
            "    res.sendStatus(apiKey && checksumKey ? 200 : 503);",
            "});",
            "app.listen(process.env.PORT || 5000);",
        ].join('\n'));
        const {externalServices}=await inspectSystemSetup({rootDir:root,dependencies});
        expect(externalServices.find(service=>service.id==='env:PAYOS')).toMatchObject({
            label:'Payos',inferred:true,status:'NEEDS_CONFIG',
            variables:[{name:'PAYOS_API_KEY'},{name:'PAYOS_CHECKSUM_KEY'}],
            features:[{method:'POST',path:'/pay',sourceFile:'server/index.js'}],
        });
        expect(externalServices.flatMap(service=>service.variables.map(variable=>variable.name))).not.toContain('PORT');
    }finally{fs.rmSync(root,{recursive:true,force:true});}
});
it('checks Docker only for required local services and reports unsupported stacks honestly',async()=>{
    const root=fixture(),other=fs.mkdtempSync(path.join(os.tmpdir(),'covai-unsupported-'));
    try {
        write(root,'server/package.json',JSON.stringify({scripts:{start:'node index.js'},dependencies:{express:'1',mysql2:'1'}}));
        write(root,'server/schema.sql','CREATE TABLE records(id INT PRIMARY KEY);');
        const probe=jest.fn(async required=>({status:required?'UNAVAILABLE':'NOT_REQUIRED',required,message:'Start Docker Desktop.'}));
        const result=await inspectSystemSetup({rootDir:root,dependencies:{checkDocker:probe}});
        expect(probe).toHaveBeenCalledWith(true);expect(result.issues.some(row=>row.code==='DOCKER_REQUIRED')).toBe(true);
        const unsupported=await inspectSystemSetup({rootDir:other,dependencies});
        expect(unsupported.status).toBe('UNSUPPORTED');expect(unsupported.docker.status).toBe('NOT_CHECKED');
    }finally{fs.rmSync(root,{recursive:true,force:true});fs.rmSync(other,{recursive:true,force:true});}
});
it('auto-detects unambiguous full-stack SQL projects with inline queries and ignores test-runner config variables',async()=>{
    const root=fs.mkdtempSync(path.join(os.tmpdir(),'covai-todo-'));
    try {
        write(root,'client/package.json',JSON.stringify({scripts:{dev:'vite'},dependencies:{vite:'1',react:'18'}}));
        write(root,'server/package.json',JSON.stringify({scripts:{start:'node index.js'},dependencies:{express:'1',mysql2:'1'}}));
        write(root,'server/index.js',"import express from 'express';import mysql from 'mysql2/promise';const app=express();const pool=mysql.createPool({host:process.env.DB_HOST,port:process.env.DB_PORT,user:process.env.DB_USER,password:process.env.DB_PASSWORD,database:process.env.DB_NAME});app.get('/api/todos',async(_req,res)=>{const [rows]=await pool.query('SELECT * FROM todos ORDER BY created_at DESC');res.json(rows);});app.listen(process.env.PORT||5000);");
        write(root,'server/playwright.config.mjs','export default { use: { baseURL: process.env.AUT_URL }, forbidOnly: !!process.env.CI };');
        const result=await inspectSystemSetup({rootDir:root,dependencies});
        expect(result.ready).toBe(true);
        expect(result.status).toBe('READY');
        expect(result.candidateConfig).toMatchObject({
            frontend:{directory:'client'},
            backend:{directory:'server',healthPath:'/api/todos'},
            database:{engine:'mysql',initSql:'.covai/generated-schema.sql'}
        });
        expect(result.environment.every(row=>row.status==='MANAGED')).toBe(true);
        expect(result.environment.some(row=>row.name==='AUT_URL'||row.name==='CI')).toBe(false);
    }finally{fs.rmSync(root,{recursive:true,force:true});}
});
it('resolves operation env paths only into the owned original and rejects secret fields in setup JSON',()=>{
    const root=fixture();
    try {
        const copy=path.join(root,'copy');fs.mkdirSync(copy);
        expect(systemTestEnvironmentDirectory(path.join(copy,'server'),{rootDir:copy,originalRootDir:root})).toBe(path.join(root,'server'));
        const unrelated=path.join(root,'unrelated');expect(systemTestEnvironmentDirectory(unrelated,{rootDir:copy,originalRootDir:root})).toBe(unrelated);
        expect(systemSetupConfig.safeParse({frontend:{directory:'../outside'},backend:{directory:'server',healthPath:'/'},database:null}).success).toBe(false);
        expect(systemSetupConfig.safeParse({frontend:{directory:'client'},backend:{directory:'server',healthPath:'/'},database:null,apiKey:'do-not-store'}).success).toBe(false);
    }finally{fs.rmSync(root,{recursive:true,force:true});}
});
it('denies a foreign snapshot before inspecting files or probing Docker',async()=>{
    const probe=jest.fn(),db={projectSnapshot:{findFirst:jest.fn(async()=>null)}};
    const res={status:jest.fn().mockReturnThis(),json:jest.fn()};
    await createSystemSetupControllers({db,dependencies:{checkDocker:probe}}).inspect({user:{id:'foreign'},params:{snapshotId:'snapshot'}},res);
    expect(res.status).toHaveBeenCalledWith(404);expect(probe).not.toHaveBeenCalled();
});
it('does not block selected application startup on an unused package credential',async()=>{
    const root=fixture();
    try {
        write(root,'server/.env.test','STRIPE_SECRET_KEY=sandbox');
        write(root,'tools/package.json',JSON.stringify({scripts:{start:'node index.js'}}));
        write(root,'tools/index.js','if(!process.env.UNUSED_PROVIDER_TOKEN)throw Error();');
        const report=await inspectSystemSetup({rootDir:root,dependencies});
        expect(report.ready).toBe(true);
        expect(report.environment.find(row=>row.name==='UNUSED_PROVIDER_TOKEN')).toMatchObject({status:'MAY_BE_NEEDED',required:false});
    } finally {fs.rmSync(root,{recursive:true,force:true});}
});
it('accepts a server entry file in a backend-only package without a start script',async()=>{
    const root=fs.mkdtempSync(path.join(os.tmpdir(),'covai-preflight-'));
    try {
        write(root,'package.json',JSON.stringify({main:'index.js',scripts:{test:'echo'},dependencies:{express:'^4'}}));
        write(root,'app.js',"const express=require('express');const app=express();app.post('/x',(q,s)=>s.json({}));app.listen(4000);");
        const report=await inspectSystemSetup({rootDir:root,dependencies});
        expect(report.candidateConfig).toMatchObject({backendOnly:true});
        expect(report.issues).not.toContainEqual(expect.objectContaining({code:'START_SCRIPT_REQUIRED'}));
    } finally {fs.rmSync(root,{recursive:true,force:true});}
});
it('discovers package metadata even after the source context budget has been consumed',async()=>{
    const root=fs.mkdtempSync(path.join(os.tmpdir(),'covai-large-preflight-'));
    try {
        for(let index=0;index<5;index++)write(root,`a-${index}.js`,'// filler\n'+' '.repeat(39000));
        write(root,'web/package.json',JSON.stringify({scripts:{dev:'vite'},devDependencies:{vite:'7'}}));
        const report=await inspectSystemSetup({rootDir:root,dependencies});
        expect(report.packages).toEqual([{directory:'web',startScripts:['dev']}]);
        expect(report.candidateConfig).toMatchObject({frontendOnly:true,unified:true});
    } finally {fs.rmSync(root,{recursive:true,force:true});}
});
const environmentDb=root=>({projectSnapshot:{findFirst:jest.fn(async()=>({id:'snapshot',projectId:'project',rootDir:root}))},project:{findFirst:jest.fn(async()=>({id:'project',ownerId:'owner',workspaceRevision:0}))},job:{findFirst:jest.fn(async()=>null)}});
it('groups setup providers with route evidence and hard-coded credential locations',async()=>{
    const root=fixture();
    try {
        write(root,'server/pay.js',"const stripe = require('stripe')('example-key');\napp.post('/create-checkout-session', () => stripe.checkout.sessions.create({}));");
        write(root,'server/index.js',"import OpenAI from 'openai';\napp.post('/ai', () => new OpenAI({apiKey:process.env.AI_API_KEY}));");
        const result=await inspectSystemSetup({rootDir:root,dependencies});
        const feature={method:'POST',path:'/ai',sourceFile:'server/index.js',line:2};
        expect(result.environment.find(row=>row.name==='AI_API_KEY')).toMatchObject({provider:{id:'openai'},features:[feature]});
        expect(result.externalServices).toMatchObject([
            {id:'openai',status:'NEEDS_CONFIG',features:[feature]},
            {id:'stripe',status:'HARDCODED',
                variables:[{name:'STRIPE_SECRET_KEY',envFile:'server/.env.test',status:'MISSING',required:false}],
                features:[{method:'POST',path:'/create-checkout-session',sourceFile:'server/pay.js',line:2}],
                hardcoded:[{sourceFile:'server/pay.js',line:1,envName:'STRIPE_SECRET_KEY'}]},
        ]);
        expect(result.externalServices[1].guidance).toContain('process.env.STRIPE_SECRET_KEY');
        const args={snapshotId:'snapshot',userId:'owner',db:environmentDb(root),dependencies};
        await expect(importSystemTestEnvironment({...args,input:{expectedWorkspaceRevision:0,dryRun:true,
            content:'STRIPE_SECRET_KEY=sk_test_fixture\nSTRIPE_X=sk_live_x',
        }})).resolves.toEqual({
            recognized:[{name:'STRIPE_SECRET_KEY',envFile:'server/.env.test',service:'Stripe',action:'add'}],
            ignored:[],rejected:[{name:'STRIPE_X',reason:'LIVE_KEY'}],saved:false,
        });
        await expect(saveSystemTestEnvironment({...args,input:{expectedWorkspaceRevision:0,
            variables:[{envFile:'server/.env.test',name:'STRIPE_SECRET_KEY',value:'sk_test_fixture'}],
        }})).resolves.toEqual({saved:1});
        const saved=await inspectSystemSetup({rootDir:root,dependencies});
        expect(saved.externalServices.find(service=>service.id==='stripe')).toMatchObject({
            status:'HARDCODED',variables:[{name:'STRIPE_SECRET_KEY',status:'PRESENT',required:false}],
        });
    } finally {fs.rmSync(root,{recursive:true,force:true});}
});
it('classifies dotenv keys on dry run and saves recognized keys only on import',async()=>{
    const root=fixture();
    try {
        write(root,'server/webhook.js','const signingSecret = process.env.STRIPE_WEBHOOK_SECRET;');
        write(root,'server/.env.test','AI_API_KEY=existing');
        const envFile=path.join(root,'server/.env.test');
        const content='AI_API_KEY=sandbox\nVITE_ANALYTICS_KEY=fixture\nUNKNOWN_KEY=ignored\nSTRIPE_SECRET_KEY=sk_live_x\nSTRIPE_WEBHOOK_SECRET=';
        const args={snapshotId:'snapshot',userId:'owner',db:environmentDb(root),dependencies};
        const dryRun=await importSystemTestEnvironment({...args,input:{expectedWorkspaceRevision:0,content,dryRun:true}});
        expect(dryRun).toEqual({
            recognized:[
                {name:'AI_API_KEY',envFile:'server/.env.test',service:'OpenAI',action:'replace'},
                {name:'VITE_ANALYTICS_KEY',envFile:'client/.env.test',service:'Application',action:'add'},
            ],
            ignored:['UNKNOWN_KEY'],
            rejected:[{name:'STRIPE_SECRET_KEY',reason:'LIVE_KEY'},{name:'STRIPE_WEBHOOK_SECRET',reason:'EMPTY'}],
            saved:false,
        });
        expect(fs.readFileSync(envFile,'utf8')).toBe('AI_API_KEY=existing');
        expect(fs.existsSync(path.join(root,'client/.env.test'))).toBe(false);
        expect(await importSystemTestEnvironment({...args,input:{expectedWorkspaceRevision:0,content,dryRun:false}}))
            .toEqual({...dryRun,saved:true});
        expect(fs.readFileSync(envFile,'utf8')).toBe('AI_API_KEY=existing');
        expect(fs.existsSync(path.join(root,'client/.env.test'))).toBe(false);
        expect(readAssessmentTestEnvironment(path.join(root,'server'))).toEqual({AI_API_KEY:'sandbox'});
        expect(readAssessmentTestEnvironment(path.join(root,'client'))).toEqual({VITE_ANALYTICS_KEY:'fixture'});
    } finally {fs.rmSync(root,{recursive:true,force:true});}
});
it('rejects a live credential before writing any submitted environment values',async()=>{
    const root=fixture();
    try {
        const variables=[
            {envFile:'client/.env.test',name:'VITE_ANALYTICS_KEY',value:'fixture'},
            {envFile:'server/.env.test',name:'STRIPE_SECRET_KEY',value:'sk_live_x'},
        ];
        await expect(saveSystemTestEnvironment({snapshotId:'snapshot',userId:'owner',db:environmentDb(root),input:{expectedWorkspaceRevision:0,variables},dependencies}))
            .rejects.toMatchObject({statusCode:422,code:'LIVE_CREDENTIAL_REJECTED',details:{variables:['STRIPE_SECRET_KEY']}});
        expect(fs.existsSync(path.join(root,'client/.env.test'))).toBe(false);
        expect(fs.existsSync(path.join(root,'server/.env.test'))).toBe(false);
    } finally {fs.rmSync(root,{recursive:true,force:true});}
});
it('saves sandbox values from the dialog in memory without returning secrets',async()=>{
    const root=fixture(),db=environmentDb(root);
    try {
        write(root,'server/.env','STRIPE_SECRET_KEY=production-unchanged');
        const setup=createSystemSetupControllers({db,dependencies});
        const req={params:{snapshotId:'snapshot'},user:{id:'owner'},body:{expectedWorkspaceRevision:0,variables:[{envFile:'server/.env.test',name:'STRIPE_SECRET_KEY',value:'sandbox-test-key'}]}};
        const res={status:jest.fn().mockReturnThis(),json:jest.fn()};
        await setup.environment(req,res);
        expect(res.json).toHaveBeenCalledWith({success:true,data:{saved:1}});
        expect(fs.existsSync(path.join(root,'server/.env.test'))).toBe(false);
        expect(readAssessmentTestEnvironment(path.join(root,'server'))).toEqual({STRIPE_SECRET_KEY:'sandbox-test-key'});
        expect(fs.readFileSync(path.join(root,'server/.env'),'utf8')).toBe('STRIPE_SECRET_KEY=production-unchanged');
        const report=await inspectSystemSetup({rootDir:root,dependencies});
        expect(report.ready).toBe(true);
        expect(report.environment.find(row=>row.name==='STRIPE_SECRET_KEY')).toMatchObject({status:'PRESENT',storage:'MEMORY'});
        expect(report.secrets).toEqual({storage:'MEMORY',expiresAt:expect.any(String),updatedAt:expect.any(String),legacyFiles:[]});
        expect(JSON.stringify(report)).not.toContain('sandbox-test-key');
    } finally {fs.rmSync(root,{recursive:true,force:true});}
});
it('clears memory and optionally removes only detected legacy files',async()=>{
    const root=fixture(),db=environmentDb(root);
    try {
        const setup=createSystemSetupControllers({db,dependencies});
        const req={params:{snapshotId:'snapshot'},user:{id:'owner'}};
        const res={status:jest.fn().mockReturnThis(),json:jest.fn()};
        const revision={expectedWorkspaceRevision:0};
        write(root,'server/.env.test','STRIPE_SECRET_KEY=legacy-sandbox');
        write(root,'client/.env.test','UNDETECTED_KEY=preserved');
        await setup.environment({...req,body:{...revision,variables:[
            {envFile:'server/.env.test',name:'STRIPE_SECRET_KEY',value:'memory-sandbox'},
            {envFile:'client/.env.test',name:'VITE_ANALYTICS_KEY',value:'memory-analytics'},
        ]}},res);
        await setup.deleteEnvironment({...req,body:revision},res);
        expect(res.json).toHaveBeenLastCalledWith({success:true,data:{cleared:true,removedFiles:[]}});
        expect(readAssessmentTestEnvironment(path.join(root,'server'))).toEqual({STRIPE_SECRET_KEY:'legacy-sandbox'});
        expect(readAssessmentTestEnvironment(path.join(root,'client'))).toEqual({UNDETECTED_KEY:'preserved'});
        const report=await inspectSystemSetup({rootDir:root,dependencies});
        expect(report.environment.find(row=>row.name==='STRIPE_SECRET_KEY')).toMatchObject({status:'PRESENT',storage:'FILE'});
        expect(report.secrets).toEqual({storage:'MEMORY',expiresAt:null,updatedAt:null,legacyFiles:['server/.env.test']});
        await setup.deleteEnvironment({...req,body:{...revision,removeLegacyFiles:true}},res);
        expect(res.json).toHaveBeenLastCalledWith({success:true,data:{cleared:true,removedFiles:['server/.env.test']}});
        expect(fs.existsSync(path.join(root,'server/.env.test'))).toBe(false);
        expect(fs.existsSync(path.join(root,'client/.env.test'))).toBe(true);
    } finally {fs.rmSync(root,{recursive:true,force:true});}
});
it.each([['server/.env','STRIPE_SECRET_KEY'],['server/.env.test','NODE_OPTIONS'],['client/.env.test','STRIPE_SECRET_KEY']])('rejects an unapproved credential destination %s:%s',async(envFile,name)=>{
    const root=fixture();
    try {
        await expect(saveSystemTestEnvironment({snapshotId:'snapshot',userId:'owner',db:environmentDb(root),input:{expectedWorkspaceRevision:0,variables:[{envFile,name,value:'do-not-save'}]},dependencies})).rejects.toMatchObject({statusCode:422});
        expect(fs.existsSync(path.join(root,envFile))).toBe(false);
    } finally {fs.rmSync(root,{recursive:true,force:true});}
});
it('refuses credential changes during active jobs, after source revision changes, or without owner approval capability',async()=>{
    const root=fixture(),db=environmentDb(root),input={expectedWorkspaceRevision:0,variables:[{envFile:'server/.env.test',name:'STRIPE_SECRET_KEY',value:'do-not-save'}]};
    try {
        db.job.findFirst.mockResolvedValueOnce({id:'active'});
        await expect(saveSystemTestEnvironment({snapshotId:'snapshot',userId:'owner',db,input,dependencies})).rejects.toMatchObject({statusCode:409});
        await expect(saveSystemTestEnvironment({snapshotId:'snapshot',userId:'owner',db,input:{...input,expectedWorkspaceRevision:1},dependencies})).rejects.toMatchObject({statusCode:409});
        db.project.findFirst.mockResolvedValue({id:'project',ownerId:'owner',workspaceRevision:0});
        db.projectMember={findUnique:jest.fn(async()=>({role:'EDITOR'}))};
        await expect(saveSystemTestEnvironment({snapshotId:'snapshot',userId:'editor',db,input,dependencies})).rejects.toMatchObject({statusCode:403});
        expect(fs.existsSync(path.join(root,'server/.env.test'))).toBe(false);
    } finally {fs.rmSync(root,{recursive:true,force:true});}
});

it('exposes backend external service key inputs even when frontend files exceed 120KB or use dynamic env loading', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'covai-monorepo-keys-'));
    try {
        write(root, 'client/package.json', JSON.stringify({ scripts: { dev: 'vite' }, dependencies: { vite: '1' } }));
        for (let i = 0; i < 6; i++) {
            write(root, `client/src/Component${i}.jsx`, `export const c${i} = "${'x'.repeat(25000)}";`);
        }
        write(root, 'server/package.json', JSON.stringify({
            scripts: { start: 'node src/index.js' },
            dependencies: { express: '1', stripe: '1', '@google/generative-ai': '1', openai: '1' },
        }));
        write(root, 'server/src/index.js', "import express from 'express'; const app = express(); app.get('/api/health', (_q, r) => r.json({ ok: true })); app.listen(5000);");
        write(root, 'server/src/services/ai.js', "export function init() { return process.env.GEMINI_API_KEY || ''; }");
        write(root, 'server/src/services/pay.js', "export function pay() { return process.env.STRIPE_SECRET_KEY || ''; }");

        const report = await inspectSystemSetup({ rootDir: root, dependencies });
        const gemini = report.externalServices.find((s) => s.id === 'gemini');
        const stripe = report.externalServices.find((s) => s.id === 'stripe');
        const openai = report.externalServices.find((s) => s.id === 'openai');

        expect(gemini.variables).toEqual([expect.objectContaining({ name: 'GEMINI_API_KEY', envFile: 'server/.env.test' })]);
        expect(stripe.variables).toEqual([expect.objectContaining({ name: 'STRIPE_SECRET_KEY', envFile: 'server/.env.test' })]);
        expect(openai.variables).toEqual([expect.objectContaining({ name: 'OPENAI_API_KEY', envFile: 'server/.env.test' })]);
    } finally {
        fs.rmSync(root, { recursive: true, force: true });
    }
});

it('auto-manages internal crypto/PEM/origin/callback settings and never prompts for mockable flags as external keys', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'covai-auto-mockable-'));
    try {
        write(root, 'frontend/package.json', JSON.stringify({ scripts: { dev: 'vite' }, dependencies: { vite: '1' } }));
        write(root, 'frontend/src/cfg.js', 'export const hosts = import.meta.env.VITE_APPROVED_IMAGE_HOSTS;');
        write(root, 'backend/package.json', JSON.stringify({
            scripts: { start: 'node app.js' },
            dependencies: { express: '1', stripe: '1', '@google/generative-ai': '1' },
        }));
        write(root, 'backend/app.js', [
            "import express from 'express';",
            "const app = express();",
            "app.get('/orders', (_req, res) => {",
            "  return res.json({",
            "    aiFlag: process.env.AI_SUPPORT_ENABLED,",
            "    cdn: process.env.APPROVED_IMAGE_CDN_ORIGINS,",
            "    devMfa: process.env.DEV_ADMIN_MFA_ASSURANCE,",
            "    enc: process.env.ENCRYPTION_MASTER_KEY,",
            "    hmac: process.env.AUTH_EMAIL_HMAC_SECRET,",
            "    privPem: process.env.JWT_PRIVATE_KEY_PEM,",
            "    pubPem: process.env.JWT_PUBLIC_KEY_PEM,",
            "    cb: process.env.GOOGLE_REDIRECT_URI,",
            "    proxy: process.env.TRUST_PROXY,",
            "    llmGeneric: process.env.LLM_PROVIDER_API_KEY,",
            "    geminiModel: process.env.GEMINI_MODEL,",
            "    geminiKey: process.env.GEMINI_API_KEY,",
            "    stripeKey: process.env.STRIPE_SECRET_KEY,",
            "  });",
            "});",
            "app.listen(4000);",
        ].join('\n'));

        const report = await inspectSystemSetup({ rootDir: root, dependencies });
        expect(report.ready).toBe(true);
        const serviceIds = report.externalServices.map((s) => s.id);
        expect(serviceIds).toEqual(['gemini', 'stripe']);
        const serviceVarNames = report.externalServices.flatMap((s) => s.variables.map((v) => v.name));
        expect(serviceVarNames).toEqual(['GEMINI_API_KEY', 'STRIPE_SECRET_KEY']);

        for (const managedName of [
            'APPROVED_IMAGE_CDN_ORIGINS',
            'ENCRYPTION_MASTER_KEY',
            'AUTH_EMAIL_HMAC_SECRET',
            'JWT_PRIVATE_KEY_PEM',
            'JWT_PUBLIC_KEY_PEM',
            'GOOGLE_REDIRECT_URI',
            'TRUST_PROXY',
            'VITE_APPROVED_IMAGE_HOSTS',
        ]) {
            expect(report.environment.find((e) => e.name === managedName)?.status).toBe('MANAGED');
        }
    } finally {
        fs.rmSync(root, { recursive: true, force: true });
    }
});

it('generates EC P-256 PEM keypairs when project JWT code specifies ES256 and RSA otherwise', () => {
    const es256Env = buildAutomaticTestEnvironment({
        files: [
            { path: 'src/env.js', content: 'const k1 = process.env.JWT_PRIVATE_KEY_PEM; const k2 = process.env.JWT_PUBLIC_KEY_PEM;' },
            { path: 'src/crypto.js', content: "const header = { alg: 'ES256', typ: 'JWT' };" },
        ],
        port: 4000,
    });
    expect(crypto.createPrivateKey(es256Env.JWT_PRIVATE_KEY_PEM).asymmetricKeyType).toBe('ec');
    expect(crypto.createPublicKey(es256Env.JWT_PUBLIC_KEY_PEM).asymmetricKeyType).toBe('ec');

    const rsaEnv = buildAutomaticTestEnvironment({
        files: [
            { path: 'src/env.js', content: 'const k1 = process.env.JWT_PRIVATE_KEY_PEM; const k2 = process.env.JWT_PUBLIC_KEY_PEM;' },
        ],
        port: 4000,
    });
    expect(crypto.createPrivateKey(rsaEnv.JWT_PRIVATE_KEY_PEM).asymmetricKeyType).toBe('rsa');
    expect(crypto.createPublicKey(rsaEnv.JWT_PUBLIC_KEY_PEM).asymmetricKeyType).toBe('rsa');
});
