import jwt from 'jsonwebtoken';
import 'dotenv/config';

const token = jwt.sign(
  { userId: 'cmv7olmrj0000ys7k8jr6tw0y', userEmail: 'thuanhuugl@gmail.com', userName: 'Nhthuando' },
  process.env.JWT_SECRET,
  { expiresIn: '1h' }
);
const snapshotId = 'cmvkoc4yu00016s7km9wahy5v';

const catRes = await fetch(`http://localhost:5000/api/coverage/${snapshotId}/system/catalog`, {
  headers: { 'Authorization': `Bearer ${token}` }
});
const catData = await catRes.json();
console.log('Catalog count:', catData.data?.scenarios?.length);
console.log('Scenarios:', JSON.stringify((catData.data?.scenarios || []).map(s => ({ id: s.id, title: s.title, reviewState: s.reviewState })), null, 2));

const scenarioIds = (catData.data?.scenarios || []).map(s => s.id);

const discRes = await fetch(`http://localhost:5000/api/coverage/${snapshotId}/system/discovery?executionMode=frontend`, {
  headers: { 'Authorization': `Bearer ${token}` }
});
const disc = (await discRes.json()).data;

const res = await fetch(`http://localhost:5000/api/coverage/${snapshotId}/system/assessments`, {
  method: 'POST',
  headers: {
    'Content-Type': 'application/json',
    'Authorization': `Bearer ${token}`
  },
  body: JSON.stringify({
    ...disc,
    reviewMode: 'scenario',
    testFiles: disc.testFiles,
    scenarioIds,
  })
});

const data = await res.json();
console.log('POST Status:', res.status);
console.log('POST Response:', JSON.stringify(data, null, 2));
process.exit(0);
