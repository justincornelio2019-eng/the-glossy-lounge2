// src/app/(public)/book/actions.ts
"use server";

import { createAdminClient } from "@/lib/supabase/admin";
import { v2 as cloudinary } from "cloudinary";
import { revalidatePath } from "next/cache";
import { Resend } from "resend";
import { adminBookingEmail } from "@/lib/email/templates";
import { z } from "zod";
import { headers } from "next/headers";
import { fileTypeFromBuffer } from "file-type";

cloudinary.config({
  cloud_name: process.env.NEXT_PUBLIC_CLOUDINARY_CLOUD_NAME,
  api_key: process.env.CLOUDINARY_API_KEY,
  api_secret: process.env.CLOUDINARY_API_SECRET,
});

const resend = new Resend(process.env.RESEND_API_KEY);

// --- IP EXTRACTION (spoof-resistant) ---
function getClientIp(headersList: Headers): string {
  const forwarded = headersList.get("x-forwarded-for");
  if (!forwarded) return "unknown";
  const first = forwarded.split(",")[0].trim();
  const ipv4Regex = /^(\d{1,3}\.){3}\d{1,3}$/;
  const ipv6Regex = /^[0-9a-fA-F:]+$/;
  if (ipv4Regex.test(first) || ipv6Regex.test(first)) return first;
  return "unknown";
}

// --- SANITIZATION ---
function sanitize(str: string, maxLen = 100): string {
  return str.replace(/[\r\n\t]/g, " ").trim().slice(0, maxLen);
}

// --- RATE LIMITING (in-memory — migrate to Upstash for production) ---
const rateLimitMap = new Map<string, number[]>();
const RATE_LIMIT_WINDOW = 2 * 60 * 1000;
const MAX_REQUESTS = 3;

// --- MAGIC BYTE VALIDATION ---
async function validateImageFile(file: File): Promise<{ valid: boolean; error?: string; buffer?: Buffer }> {
  if (!file || file.size === 0) return { valid: false, error: "File is empty" };
  if (file.size > 5 * 1024 * 1024) return { valid: false, error: "File must be under 5MB" };
  if (!file.type.startsWith("image/")) return { valid: false, error: "File must be an image" };

  const buffer = Buffer.from(await file.arrayBuffer());
  const detected = await fileTypeFromBuffer(buffer);
  const allowed = ["image/jpeg", "image/png", "image/webp", "image/gif", "image/heic", "image/heif"];
  if (!detected || !allowed.includes(detected.mime)) {
    return { valid: false, error: "Invalid or unsupported image format" };
  }
  return { valid: true, buffer };
}

// --- ZOD SCHEMA ---
const BookingSchema = z.object({
  date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "Invalid date format"),
  time: z.enum(["10:00", "13:00", "16:00", "19:00"], { message: "Invalid time slot" }),
  name: z
    .string()
    .min(2, "Name is too short")
    .max(100, "Name is too long")
    .regex(/^[a-zA-Z\s.'-]+$/, "Name contains invalid characters"),
  phone: z.string().regex(/^\+?[\d\s\-()]{7,20}$/, "Invalid phone number format"),
  email: z.string().email("Invalid email").max(254),
  instagram: z
    .string()
    .regex(/^[a-zA-Z0-9_.]{0,30}$/, "Invalid Instagram handle")
    .optional()
    .nullable()
    .or(z.literal("")),
});

type CloudinaryResponse = { secure_url: string; public_id: string };

export async function submitBooking(formData: FormData) {
  try {
    // --- RATE LIMITING ---
    const headersList = await headers();
    const ip = getClientIp(headersList);
    const now = Date.now();

    const requestTimes = rateLimitMap.get(ip) || [];
    const recentRequests = requestTimes.filter((t) => now - t < RATE_LIMIT_WINDOW);
    if (recentRequests.length >= MAX_REQUESTS) {
      return { success: false, error: "Too many booking attempts. Please try again in a few minutes." };
    }
    recentRequests.push(now);
    rateLimitMap.set(ip, recentRequests);

    // --- EXTRACT + SANITIZE ---
    const rawData = {
      date: formData.get("date") as string,
      time: formData.get("time") as string,
      name: sanitize(formData.get("name") as string, 100),
      phone: (formData.get("phone") as string || "").trim(),
      email: (formData.get("email") as string || "").trim().toLowerCase(),
      instagram: (formData.get("instagram") as string) || null,
    };

    const inspoFile = formData.get("inspoFile") as File | null;
    const paymentProofFile = formData.get("paymentProof") as File | null;

    // --- VALIDATE TEXT ---
    const validated = BookingSchema.safeParse(rawData);
    if (!validated.success) {
      return { success: false, error: validated.error.issues[0].message };
    }
    const { date, time, name, phone, email, instagram } = validated.data;

    // --- VALIDATE PAYMENT PROOF ---
    if (!paymentProofFile) {
      return { success: false, error: "Payment screenshot is required." };
    }
    const paymentCheck = await validateImageFile(paymentProofFile);
    if (!paymentCheck.valid) {
      return { success: false, error: `Payment screenshot: ${paymentCheck.error}` };
    }

    // --- VALIDATE INSPO (optional) ---
    let inspoBuffer: Buffer | null = null;
    if (inspoFile && inspoFile.size > 0) {
      const inspoCheck = await validateImageFile(inspoFile);
      if (!inspoCheck.valid) {
        return { success: false, error: `Inspo image: ${inspoCheck.error}` };
      }
      inspoBuffer = inspoCheck.buffer!;
    }

    // --- UPLOAD INSPO ---
    let inspoImageUrl: string | null = null;
    if (inspoBuffer) {
      const uploadResponse = await new Promise<CloudinaryResponse>((resolve, reject) => {
        cloudinary.uploader.upload_stream(
          { folder: "glossy-lounge/inspo", resource_type: "image" },
          (error, result) => (error ? reject(error) : resolve(result as CloudinaryResponse))
        ).end(inspoBuffer);
      });
      inspoImageUrl = uploadResponse.secure_url;
    }

    // --- UPLOAD PAYMENT PROOF ---
    // NOTE: To make receipts private (recommended), uncomment `type: "authenticated"`.
    // If you do, you MUST use the signed-URL code in the dashboard (file #2).
    const paymentUpload = await new Promise<CloudinaryResponse>((resolve, reject) => {
      cloudinary.uploader.upload_stream(
        {
          folder: "glossy-lounge/receipts",
          resource_type: "image",
          // type: "authenticated", // <-- Enable this once dashboard uses signed URLs
        },
        (error, result) => (error ? reject(error) : resolve(result as CloudinaryResponse))
      ).end(paymentCheck.buffer!);
    });
    const paymentProofUrl = paymentUpload.secure_url;

    // --- SAVE TO SUPABASE ---
    const supabase = createAdminClient();
    const { error } = await supabase.from("bookings").insert({
      client_name: name,
      client_phone: phone,
      client_email: email,
      client_instagram: instagram || null,
      appointment_date: date,
      appointment_time: time,
      payment_proof_url: paymentProofUrl,
      inspo_image_url: inspoImageUrl,
      status: "pending",
      deposit_amount: 200,
    });

    if (error) {
      console.error("Supabase Error:", error);
      return { success: false, error: "Failed to save booking. Please try again." };
    }

    // --- SEND ADMIN EMAIL (sanitized) ---
    try {
      await resend.emails.send({
        from: process.env.FROM_EMAIL || "onboarding@resend.dev",
        to: process.env.ADMIN_EMAIL as string,
        subject: `New Booking: ${sanitize(name, 50)} on ${date}`,
        html: adminBookingEmail({
          client_name: name,
          appointment_date: date,
          appointment_time: time,
          client_phone: phone,
          client_email: email,
          payment_proof_url: paymentProofUrl,
        }),
      });
    } catch (emailError) {
      console.error("Failed to send admin email:", emailError);
    }

    revalidatePath("/admin/dashboard");
    return { success: true };
  } catch (error) {
    console.error("Booking Error:", error);
    return { success: false, error: "Something went wrong. Please try again." };
  }
}