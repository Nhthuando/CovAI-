import jwt from 'jsonwebtoken';
import 'dotenv/config';
import prisma from './src/config/prisma.js';
const u = await prisma.user.findFirst({ where: { id: 'cmwvjiuaz00003g7kkbwyc9id' } });
const token = jwt.sign({ userId: u.id, userEmail: u.email, userName: u.username ?? u.name }, process.env.JWT_SECRET, { expiresIn: '1h' });
const { password, ...safe } = u;
console.log(JSON.stringify({ token, user: { ...safe, token } }));
process.exit(0);
