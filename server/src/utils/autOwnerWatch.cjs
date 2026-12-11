// Preloaded into every Node process of an application under test. CovAI can be
// killed without running its cleanup (a restart by nodemon, a closed terminal);
// the application would then keep running, hold its port and lock its workspace.
// Each process therefore stops itself once the CovAI process that started it is gone.
const ownerPid = Number(process.env.COVAI_OWNER_PID);
if (Number.isInteger(ownerPid) && ownerPid > 0 && ownerPid !== process.pid) {
    const timer = setInterval(() => {
        try {
            process.kill(ownerPid, 0);
        } catch (error) {
            // EPERM means the owner exists but belongs to another user.
            if (error.code === 'ESRCH') process.exit(0);
        }
    }, 3000);
    timer.unref();
}
