import prisma from '../src/config/prisma.js';
import { syncSystemScenarioCatalog } from '../src/services/systemScenarioCatalog.service.js';

async function main() {
  const snapshots = await prisma.projectSnapshot.findMany({
    take: 3,
    orderBy: { createdAt: 'desc' },
    include: { project: true }
  });

  console.log('Recent snapshots:');
  for (const s of snapshots) {
    console.log(`- ID: ${s.id}, Project: ${s.project.name}, Path: ${s.storagePath}`);
  }

  const latest = snapshots[0];
  if (!latest) return;

  const rootDir = latest.storagePath;
  console.log(`Syncing scenarios for latest snapshot ${latest.id} at ${rootDir}`);
  const res = await syncSystemScenarioCatalog({ client: prisma, snapshotId: latest.id, rootDir });
  console.log(`Found ${res.scenarios.length} scenarios.`);

  for (const scenario of res.scenarios) {
    await prisma.systemScenario.update({
      where: { id: scenario.id },
      data: { reviewState: 'EXPECTED_CONFIRMED' }
    });
  }
  console.log('All scenarios set to EXPECTED_CONFIRMED successfully!');
}

main()
  .catch(console.error)
  .finally(() => prisma.$disconnect());
