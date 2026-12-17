import { Router, type RequestHandler } from 'express';

export function createUserRouter(requireAuth: RequestHandler): Router {
  const router = Router();

  router.get('/me', requireAuth, (req, res) => {
    const user = req.user!;
    res.status(200).json({
      success: true,
      data: {
        id: user.id,
        name: user.name,
        email: user.email,
        role: user.role,
        verificationStatus: user.verificationStatus,
        image: user.image ?? null,
        emailVerified: user.emailVerified,
      },
    });
  });

  return router;
}
