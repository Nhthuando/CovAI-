const randomAdmissionId = () => {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
    return crypto.randomUUID();
  }
  return `admission-${Date.now()}-${Math.random().toString(36).slice(2)}`;
};

const emit = (name, detail) => {
  if (typeof window === "undefined") return;
  window.dispatchEvent(new CustomEvent(name, { detail }));
};

export function beginJobAdmission({ type, label, projectId = null } = {}) {
  const admissionId = randomAdmissionId();
  emit("covai:job-admission-started", {
    admissionId,
    type: type || "BACKGROUND_JOB",
    label: label || "Submitting background task",
    projectId,
  });
  return admissionId;
}

export function resolveJobAdmission(admissionId, { jobId, projectId = null, type } = {}) {
  if (!admissionId) return;
  emit("covai:job-admission-resolved", {
    admissionId,
    jobId,
    projectId,
    type: type || "BACKGROUND_JOB",
  });
  if (jobId) {
    emit("covai:job-created", {
      jobId,
      projectId,
      type: type || "BACKGROUND_JOB",
    });
  }
}

export function failJobAdmission(admissionId, error, { projectId = null, type } = {}) {
  if (!admissionId) return;
  emit("covai:job-admission-failed", {
    admissionId,
    projectId,
    type: type || "BACKGROUND_JOB",
    message: error?.message || "Background task could not be submitted.",
  });
}

export function extractJobId(payload) {
  return (
    payload?.data?.job?.id ||
    payload?.data?.jobId ||
    payload?.data?.job?.jobId ||
    payload?.job?.id ||
    payload?.jobId ||
    null
  );
}
