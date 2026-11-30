import prisma from "../config/prisma.js";

export const reserveAiQuota = async () => ({ id: "unlimited" });

export const consumeAiQuota = async () => {};

export const releaseAiQuota = async () => {};

export const checkAndIncrementQuota = async () => true;

export const incrementTokenUsage = async (userId, tokens) => {
  if (!tokens || tokens <= 0) return;
  await prisma.user.update({
    where: { id: userId },
    data: { aiTokenUsage: { increment: tokens } }
  });
};
