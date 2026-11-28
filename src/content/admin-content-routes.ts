import { Router, Response } from "express";
import type { TestimonialStatus } from "../generated/prisma/enums";
import { prisma } from "../server/db/prisma";
import {
  AuthenticatedAdminRequest,
  recordAdminAudit,
  requireAdminSession,
} from "../security/admin-middleware";
import { generateProjectMediaUploadSignature } from "../services/media.service";

export const adminContentRouter = Router();

adminContentRouter.use(requireAdminSession(["SUPER_ADMIN", "EDITOR"]));

const VALID_TESTIMONIAL_STATUSES: TestimonialStatus[] = ["PENDING", "APPROVED", "REJECTED"];

// ─── CONTENT OPERATIONS OVERVIEW ──────────────────────────────────────────────

adminContentRouter.get("/overview", async (_req: AuthenticatedAdminRequest, res: Response) => {
  try {
    const [
      publishedArticles,
      draftArticles,
      approvedTestimonials,
      pendingTestimonials,
      openJobs,
      pendingApplications,
      recentTestimonials,
      recentJobs,
      recentApplications,
    ] = await Promise.all([
      prisma.blogPost.count({ where: { status: "PUBLISHED", deletedAt: null } }),
      prisma.blogPost.count({ where: { status: "DRAFT", deletedAt: null } }),
      prisma.testimonial.count({ where: { status: "APPROVED", deletedAt: null } }),
      prisma.testimonial.count({ where: { status: "PENDING", deletedAt: null } }),
      prisma.job.count({ where: { status: "OPEN", deletedAt: null } }),
      prisma.jobApplication.count({ where: { status: { in: ["NEW", "REVIEWING"] } } }),
      prisma.testimonial.findMany({
        where: { deletedAt: null },
        orderBy: { createdAt: "desc" },
        take: 10,
      }),
      prisma.job.findMany({
        where: { deletedAt: null },
        orderBy: { createdAt: "desc" },
        take: 10,
        include: { _count: { select: { applications: true } } },
      }),
      prisma.jobApplication.findMany({
        orderBy: { createdAt: "desc" },
        take: 10,
        include: { job: { select: { id: true, title: true } } },
      }),
    ]);

    return res.json({
      stats: {
        publishedArticles,
        draftArticles,
        approvedTestimonials,
        pendingTestimonials,
        openJobs,
        pendingApplications,
      },
      recentTestimonials,
      recentJobs,
      recentApplications,
    });
  } catch (err) {
    console.error("Content overview error:", err);
    return res.status(500).json({ error: { code: "SERVER_ERROR", message: "Failed to load content overview." } });
  }
});

// ─── TESTIMONIALS CRUD ────────────────────────────────────────────────────────

adminContentRouter.get("/testimonials", async (_req: AuthenticatedAdminRequest, res: Response) => {
  const items = await prisma.testimonial.findMany({
    where: { deletedAt: null },
    orderBy: [{ featured: "desc" }, { createdAt: "desc" }],
  });
  return res.json({ items });
});

adminContentRouter.post("/testimonials", async (req: AuthenticatedAdminRequest, res: Response) => {
  const authorName =
    typeof req.body?.authorName === "string" ? req.body.authorName.trim().slice(0, 120) : "";
  const company =
    typeof req.body?.company === "string" ? req.body.company.trim().slice(0, 120) : null;
  const role = typeof req.body?.role === "string" ? req.body.role.trim().slice(0, 120) : null;
  const quote = typeof req.body?.quote === "string" ? req.body.quote.trim().slice(0, 2000) : "";
  const rating =
    typeof req.body?.rating === "number" && req.body.rating >= 1 && req.body.rating <= 5
      ? Math.round(req.body.rating)
      : null;
  const featured = Boolean(req.body?.featured);
  const statusRaw =
    typeof req.body?.status === "string" ? req.body.status.toUpperCase() : "PENDING";
  const status: TestimonialStatus = VALID_TESTIMONIAL_STATUSES.includes(
    statusRaw as TestimonialStatus,
  )
    ? (statusRaw as TestimonialStatus)
    : "PENDING";

  if (!authorName || !quote) {
    return res.status(400).json({
      error: { code: "INVALID_INPUT", message: "Author name and quote are required." },
    });
  }

  const created = await prisma.testimonial.create({
    data: { authorName, company, role, quote, rating, featured, status },
  });

  await recordAdminAudit({
    actorId: req.authUser!.id,
    action: "TESTIMONIAL_CREATED",
    entity: "Testimonial",
    entityId: created.id,
    meta: { authorName, company, status },
    req,
  });

  return res.status(201).json({ testimonial: created });
});

adminContentRouter.patch("/testimonials/:id", async (req: AuthenticatedAdminRequest, res: Response) => {
  const id = String(req.params.id || "");
  const existing = await prisma.testimonial.findUnique({ where: { id } });
  if (!existing || existing.deletedAt) {
    return res.status(404).json({ error: { code: "NOT_FOUND", message: "Testimonial not found." } });
  }

  const data: Record<string, any> = {};
  if (typeof req.body?.authorName === "string" && req.body.authorName.trim()) {
    data.authorName = req.body.authorName.trim().slice(0, 120);
  }
  if (typeof req.body?.company === "string") {
    data.company = req.body.company.trim().slice(0, 120) || null;
  }
  if (typeof req.body?.role === "string") {
    data.role = req.body.role.trim().slice(0, 120) || null;
  }
  if (typeof req.body?.quote === "string" && req.body.quote.trim()) {
    data.quote = req.body.quote.trim().slice(0, 2000);
  }
  if (typeof req.body?.featured === "boolean") {
    data.featured = req.body.featured;
  }
  if (typeof req.body?.status === "string") {
    const st = req.body.status.toUpperCase();
    if (VALID_TESTIMONIAL_STATUSES.includes(st as TestimonialStatus)) {
      data.status = st;
    }
  }

  const updated = await prisma.testimonial.update({ where: { id }, data });

  await recordAdminAudit({
    actorId: req.authUser!.id,
    action: "TESTIMONIAL_UPDATED",
    entity: "Testimonial",
    entityId: id,
    meta: { changedFields: Object.keys(data) },
    req,
  });

  return res.json({ testimonial: updated });
});

adminContentRouter.delete("/testimonials/:id", async (req: AuthenticatedAdminRequest, res: Response) => {
  const id = String(req.params.id || "");
  const existing = await prisma.testimonial.findUnique({ where: { id } });
  if (!existing || existing.deletedAt) {
    return res.status(404).json({ error: { code: "NOT_FOUND", message: "Testimonial not found." } });
  }

  await prisma.testimonial.update({ where: { id }, data: { deletedAt: new Date() } });
  await recordAdminAudit({
    actorId: req.authUser!.id,
    action: "TESTIMONIAL_DELETED",
    entity: "Testimonial",
    entityId: id,
    meta: { authorName: existing.authorName },
    req,
  });

  return res.json({ deleted: true, id });
});

// ─── JSON CATALOG EXPORT ──────────────────────────────────────────────────────

adminContentRouter.get("/export", async (req: AuthenticatedAdminRequest, res: Response) => {
  try {
    const [blogPosts, testimonials, jobs] = await Promise.all([
      prisma.blogPost.findMany({
        where: { deletedAt: null },
        orderBy: { createdAt: "desc" },
        select: {
          id: true,
          slug: true,
          title: true,
          excerpt: true,
          tags: true,
          status: true,
          publishedAt: true,
          createdAt: true,
        },
      }),
      prisma.testimonial.findMany({
        where: { deletedAt: null },
        orderBy: { createdAt: "desc" },
        select: {
          id: true,
          authorName: true,
          company: true,
          role: true,
          quote: true,
          rating: true,
          status: true,
          featured: true,
          createdAt: true,
        },
      }),
      prisma.job.findMany({
        where: { deletedAt: null },
        orderBy: { createdAt: "desc" },
        select: {
          id: true,
          slug: true,
          title: true,
          department: true,
          location: true,
          type: true,
          status: true,
          createdAt: true,
        },
      }),
    ]);

    await recordAdminAudit({
      actorId: req.authUser!.id,
      action: "CONTENT_CATALOG_EXPORTED",
      entity: "ContentCatalog",
      entityId: "EXPORT",
      meta: {
        blogPosts: blogPosts.length,
        testimonials: testimonials.length,
        jobs: jobs.length,
      },
      req,
    });

    res.setHeader("Content-Type", "application/json; charset=utf-8");
    res.setHeader(
      "Content-Disposition",
      `attachment; filename="devcore-content-catalog-${new Date().toISOString().slice(0, 10)}.json"`,
    );
    return res.send(
      JSON.stringify(
        { exportedAt: new Date().toISOString(), blogPosts, testimonials, jobs },
        null,
        2,
      ),
    );
  } catch (err) {
    console.error("Content catalog export error:", err);
    return res.status(500).json({ error: { code: "SERVER_ERROR", message: "Export failed." } });
  }
});

// ─── CREATE & DELETE SERVICES ─────────────────────────────────────────────────

adminContentRouter.post(
  "/services",
  requireAdminSession(["SUPER_ADMIN", "EDITOR"]),
  async (req: AuthenticatedAdminRequest, res: Response) => {
    try {
      const { title, summary, deliverables, icon, displayOrder } = req.body || {};
      if (!title?.trim() || !summary?.trim()) {
        return res.status(400).json({
          error: { code: "INVALID_INPUT", message: "Service title and summary are required." },
        });
      }

      const baseSlug = String(title)
        .trim()
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, "-")
        .replace(/^-|-$/g, "");
      const existing = await prisma.service.findUnique({ where: { slug: baseSlug } });
      const slug = existing ? `${baseSlug}-${Date.now().toString(36)}` : baseSlug || `service-${Date.now()}`;

      const deliverablesList = Array.isArray(deliverables)
        ? deliverables.map((d) => String(d).trim()).filter(Boolean)
        : String(deliverables || "")
            .split(",")
            .map((d) => d.trim())
            .filter(Boolean);

      const service = await prisma.service.create({
        data: {
          slug,
          title: String(title).trim(),
          summary: String(summary).trim(),
          deliverables: deliverablesList,
          icon: String(icon || "Layers").trim() || "Layers",
          displayOrder: Number.isFinite(Number(displayOrder)) ? Number(displayOrder) : 0,
          visible: true,
          status: "PUBLISHED",
        },
      });

      await recordAdminAudit({
        actorId: req.authUser!.id,
        action: "SERVICE_CREATED",
        entity: "Service",
        entityId: service.id,
        meta: { title: service.title, slug: service.slug },
        req,
      });

      return res.status(201).json({ service });
    } catch (err) {
      console.error("Create service error:", err);
      return res.status(500).json({ error: { code: "SERVER_ERROR", message: "Failed to create service." } });
    }
  },
);

adminContentRouter.delete(
  "/services/:id",
  requireAdminSession(["SUPER_ADMIN", "EDITOR"]),
  async (req: AuthenticatedAdminRequest, res: Response) => {
    try {
      const id = String(req.params.id || "");
      const existing = await prisma.service.findUnique({ where: { id } });
      if (!existing) {
        return res.status(404).json({ error: { code: "NOT_FOUND", message: "Service not found." } });
      }

      await prisma.service.delete({ where: { id } });

      await recordAdminAudit({
        actorId: req.authUser!.id,
        action: "SERVICE_DELETED",
        entity: "Service",
        entityId: id,
        meta: { title: existing.title },
        req,
      });

      return res.json({ deleted: true, id });
    } catch (err) {
      console.error("Delete service error:", err);
      return res.status(500).json({ error: { code: "SERVER_ERROR", message: "Failed to delete service." } });
    }
  },
);

const LABEL_TO_CATEGORY: Record<string, "SAAS" | "ENTERPRISE_WEB" | "ECOMMERCE" | "AI_AUTOMATION" | "MOBILE" | "OTHER"> = {
  saas: "SAAS",
  "enterprise web": "ENTERPRISE_WEB",
  "e-commerce": "ECOMMERCE",
  ecommerce: "ECOMMERCE",
  "ai automation": "AI_AUTOMATION",
  mobile: "MOBILE",
  other: "OTHER",
};

// ─── ADMIN SHOWCASE (LAUNCHES) CRUD ──────────────────────────────────────────

adminContentRouter.get(
  "/showcase",
  requireAdminSession(["SUPER_ADMIN", "EDITOR"]),
  async (_req: AuthenticatedAdminRequest, res: Response) => {
    try {
      const items = await prisma.showcaseProduct.findMany({
        where: { deletedAt: null },
        orderBy: [{ displayOrder: "asc" }, { createdAt: "desc" }],
      });
      return res.json({ items });
    } catch (err) {
      console.error("List showcase error:", err);
      return res.status(500).json({ error: { message: "Failed to load launches." } });
    }
  },
);

adminContentRouter.post(
  "/showcase",
  requireAdminSession(["SUPER_ADMIN", "EDITOR"]),
  async (req: AuthenticatedAdminRequest, res: Response) => {
    try {
      const {
        name,
        slug: requestedSlug,
        tagline,
        description,
        category,
        badge,
        launchDate,
        techStack,
        metrics,
        liveUrl,
        coverImage,
        caseStudySlug,
        featuredOnHome,
      } = req.body || {};
      if (!name?.trim() || !tagline?.trim()) {
        return res.status(400).json({ error: { message: "Name and tagline are required." } });
      }
      const baseSlug = String(requestedSlug || name)
        .trim()
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, "-")
        .replace(/^-|-$/g, "");
      const existing = await prisma.showcaseProduct.findUnique({ where: { slug: baseSlug } });
      const slug = existing ? `${baseSlug}-${Date.now().toString(36)}` : baseSlug || `launch-${Date.now()}`;

      const catKey = String(category || "saas").trim().toLowerCase();
      const mappedCat = LABEL_TO_CATEGORY[catKey] || "SAAS";
      const tags = Array.isArray(techStack)
        ? techStack.map((t) => String(t).trim()).filter(Boolean)
        : String(techStack || "").split(",").map((t) => t.trim()).filter(Boolean);

      const normalizedBadge =
        badge === "BETA" || badge === "UPDATED" || badge === "NEW" ? badge : "NEW";
      const isFlagship = badge === "FLAGSHIP" || featuredOnHome !== false;

      const created = await prisma.showcaseProduct.create({
        data: {
          slug,
          name: String(name).trim(),
          tagline: String(tagline).trim(),
          shortDescription: String(description || tagline).trim(),
          fullDescription: String(description || tagline).trim(),
          coverImageUrl: String(coverImage || "/images/dinedesk-cover.jpg").trim(),
          coverImageId: `showcase-${Date.now()}`,
          coverImageWidth: 1200,
          coverImageHeight: 675,
          coverImageAlt: String(name).trim(),
          galleryImages: Array.isArray(metrics) ? metrics : undefined,
          category: mappedCat,
          techTags: tags,
          liveUrl: String(liveUrl || "https://dev-core-solutions-frontend.vercel.app").trim(),
          caseStudyId: caseStudySlug ? String(caseStudySlug).trim() : slug,
          badge: normalizedBadge,
          launchDate: launchDate ? new Date(launchDate) : new Date(),
          featuredOnHome: isFlagship,
          status: "PUBLISHED",
          publishedAt: new Date(),
          authorId: req.authUser!.id,
        },
      });

      return res.status(201).json({ item: created });
    } catch (err) {
      console.error("Create showcase error:", err);
      return res.status(500).json({ error: { message: "Failed to create launch." } });
    }
  },
);

adminContentRouter.patch(
  "/showcase/:id",
  requireAdminSession(["SUPER_ADMIN", "EDITOR"]),
  async (req: AuthenticatedAdminRequest, res: Response) => {
    try {
      const id = String(req.params.id || "");
      const {
        name,
        tagline,
        description,
        category,
        badge,
        launchDate,
        techStack,
        metrics,
        liveUrl,
        coverImage,
        caseStudySlug,
        featuredOnHome,
      } = req.body || {};

      const data: Record<string, any> = {};
      if (typeof name === "string" && name.trim()) data.name = name.trim();
      if (typeof tagline === "string" && tagline.trim()) data.tagline = tagline.trim();
      if (typeof description === "string") {
        const desc = description.trim();
        data.shortDescription = desc;
        data.fullDescription = desc;
      }
      if (typeof category === "string" && category.trim()) {
        data.category = LABEL_TO_CATEGORY[category.trim().toLowerCase()] || "SAAS";
      }
      if (typeof badge === "string" && badge.trim()) {
        data.badge = badge.trim().toUpperCase();
      }
      if (typeof launchDate === "string" && launchDate.trim()) {
        data.launchDate = new Date(launchDate);
      }
      if (techStack !== undefined) {
        data.techTags = Array.isArray(techStack)
          ? techStack.map((t) => String(t).trim()).filter(Boolean)
          : String(techStack || "").split(",").map((t) => t.trim()).filter(Boolean);
      }
      if (Array.isArray(metrics)) data.galleryImages = metrics;
      if (liveUrl !== undefined) data.liveUrl = liveUrl ? String(liveUrl).trim() : null;
      if (coverImage !== undefined) data.coverImageUrl = coverImage ? String(coverImage).trim() : null;
      if (caseStudySlug !== undefined) data.caseStudyId = caseStudySlug ? String(caseStudySlug).trim() : null;
      if (typeof featuredOnHome === "boolean") data.featuredOnHome = featuredOnHome;

      const updated = await prisma.showcaseProduct.update({ where: { id }, data });
      return res.json({ item: updated });
    } catch (err) {
      console.error("Update showcase error:", err);
      return res.status(500).json({ error: { message: "Failed to update launch." } });
    }
  },
);

adminContentRouter.delete(
  "/showcase/:id",
  requireAdminSession(["SUPER_ADMIN", "EDITOR"]),
  async (req: AuthenticatedAdminRequest, res: Response) => {
    try {
      const id = String(req.params.id || "");
      await prisma.showcaseProduct.update({ where: { id }, data: { deletedAt: new Date() } });
      return res.json({ deleted: true, id });
    } catch (err) {
      console.error("Delete showcase error:", err);
      return res.status(500).json({ error: { message: "Failed to delete launch." } });
    }
  },
);

// ─── ADMIN PORTFOLIO PROJECTS CRUD ───────────────────────────────────────────

adminContentRouter.get(
  "/projects",
  requireAdminSession(["SUPER_ADMIN", "EDITOR"]),
  async (_req: AuthenticatedAdminRequest, res: Response) => {
    try {
      const items = await prisma.project.findMany({
        where: { deletedAt: null },
        orderBy: [{ displayOrder: "asc" }, { createdAt: "desc" }],
      });
      return res.json({ items });
    } catch (err) {
      console.error("List projects error:", err);
      return res.status(500).json({ error: { message: "Failed to load projects." } });
    }
  },
);

adminContentRouter.post(
  "/projects",
  requireAdminSession(["SUPER_ADMIN", "EDITOR"]),
  async (req: AuthenticatedAdminRequest, res: Response) => {
    try {
      const {
        title,
        slug: requestedSlug,
        summary,
        category,
        techStack,
        challenge,
        solution,
        features,
        metrics,
        liveUrl,
        coverImage,
      } = req.body || {};
      if (!title?.trim() || !summary?.trim()) {
        return res.status(400).json({ error: { message: "Project title and summary are required." } });
      }
      const baseSlug = String(requestedSlug || title)
        .trim()
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, "-")
        .replace(/^-|-$/g, "");
      const existing = await prisma.project.findUnique({ where: { slug: baseSlug } });
      const slug = existing ? `${baseSlug}-${Date.now().toString(36)}` : baseSlug || `project-${Date.now()}`;

      const catKey = String(category || "saas").trim().toLowerCase();
      const mappedCat = LABEL_TO_CATEGORY[catKey] || "SAAS";
      const tags = Array.isArray(techStack)
        ? techStack.map((t) => String(t).trim()).filter(Boolean)
        : String(techStack || "").split(",").map((t) => t.trim()).filter(Boolean);
      const featList = Array.isArray(features)
        ? features.map((f) => String(f).trim()).filter(Boolean)
        : String(features || "").split("\n").map((f) => f.trim()).filter(Boolean);

      const created = await prisma.project.create({
        data: {
          slug,
          title: String(title).trim(),
          summary: String(summary).trim(),
          category: mappedCat,
          techTags: tags,
          coverImageUrl: String(coverImage || "/images/dinedesk-cover.jpg").trim(),
          coverImageId: `project-${Date.now()}`,
          challenge: challenge ? String(challenge).trim() : String(summary).trim(),
          solution: solution ? String(solution).trim() : String(summary).trim(),
          features: featList,
          metrics: Array.isArray(metrics) ? metrics : undefined,
          liveUrl: liveUrl ? String(liveUrl).trim() : null,
          featured: true,
          status: "PUBLISHED",
        },
      });

      return res.status(201).json({ item: created });
    } catch (err) {
      console.error("Create project error:", err);
      return res.status(500).json({ error: { message: "Failed to create project." } });
    }
  },
);

adminContentRouter.patch(
  "/projects/:id",
  requireAdminSession(["SUPER_ADMIN", "EDITOR"]),
  async (req: AuthenticatedAdminRequest, res: Response) => {
    try {
      const id = String(req.params.id || "");
      const {
        title,
        summary,
        category,
        techStack,
        challenge,
        solution,
        features,
        metrics,
        liveUrl,
        coverImage,
      } = req.body || {};

      const data: Record<string, any> = {};
      if (typeof title === "string" && title.trim()) data.title = title.trim();
      if (typeof summary === "string" && summary.trim()) data.summary = summary.trim();
      if (typeof category === "string" && category.trim()) {
        data.category = LABEL_TO_CATEGORY[category.trim().toLowerCase()] || "SAAS";
      }
      if (techStack !== undefined) {
        data.techTags = Array.isArray(techStack)
          ? techStack.map((t) => String(t).trim()).filter(Boolean)
          : String(techStack || "").split(",").map((t) => t.trim()).filter(Boolean);
      }
      if (typeof challenge === "string") data.challenge = challenge.trim();
      if (typeof solution === "string") data.solution = solution.trim();
      if (features !== undefined) {
        data.features = Array.isArray(features)
          ? features.map((f) => String(f).trim()).filter(Boolean)
          : String(features || "").split("\n").map((f) => f.trim()).filter(Boolean);
      }
      if (Array.isArray(metrics)) data.metrics = metrics;
      if (liveUrl !== undefined) data.liveUrl = liveUrl ? String(liveUrl).trim() : null;
      if (coverImage !== undefined) data.coverImageUrl = coverImage ? String(coverImage).trim() : null;

      const updated = await prisma.project.update({ where: { id }, data });
      return res.json({ item: updated });
    } catch (err) {
      console.error("Update project error:", err);
      return res.status(500).json({ error: { message: "Failed to update project." } });
    }
  },
);

adminContentRouter.delete(
  "/projects/:id",
  requireAdminSession(["SUPER_ADMIN", "EDITOR"]),
  async (req: AuthenticatedAdminRequest, res: Response) => {
    try {
      const id = String(req.params.id || "");
      await prisma.project.update({ where: { id }, data: { deletedAt: new Date() } });
      return res.json({ deleted: true, id });
    } catch (err) {
      console.error("Delete project error:", err);
      return res.status(500).json({ error: { message: "Failed to delete project." } });
    }
  },
);

adminContentRouter.post(
  "/media-signature",
  requireAdminSession(["SUPER_ADMIN", "EDITOR"]),
  async (req: AuthenticatedAdminRequest, res: Response) => {
    try {
      const fileName = typeof req.body?.fileName === "string" ? req.body.fileName : undefined;
      const sig = generateProjectMediaUploadSignature(fileName);
      return res.json(sig);
    } catch (err: any) {
      console.error("Project media signature error:", err);
      return res.status(500).json({
        error: { message: err?.message || "Failed to generate Cloudinary upload signature." },
      });
    }
  },
);
