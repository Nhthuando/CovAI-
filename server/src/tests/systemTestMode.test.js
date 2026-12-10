import {describe,it,expect} from '@jest/globals';
import {createSystemTestAnalysisJob,createAiTestsJob} from '../services/job.service.js';

describe('public system-test execution policy',()=>{
  it('rejects invalid execution modes before creating or querying a job',()=>{
    expect(()=>createSystemTestAnalysisJob({executionMode:'invalid'})).toThrow(/frontend or full/);
  });
  it('validates browser System Test generation modes',async()=>{
    await expect(createAiTestsJob({mode:'PLAYWRIGHT_E2E',executionMode:'invalid'})).rejects.toThrow(/Invalid executionMode/);
  });
  it('rejects unsupported system-test runners explicitly',()=>{
    expect(()=>createSystemTestAnalysisJob({runner:'selenium'})).toThrow(/playwright or cypress/);
  });
});
