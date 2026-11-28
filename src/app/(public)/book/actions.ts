// src/app/(public)/book/actions.ts
"use server";

import { createAdminClient } from "@/lib/supabase/admin";
import { v2 as cloudinary } from "cloudinary";
import { revalidatePath } from "next/cache";
import { Resend } from "resend";
import { adminBookingEmail } from "@/lib/email/templates";
import { z } from "zod";
import { headers } from "next/headers";

// Configure Cloudinary
cloudinary.config({
  cloud_name: process.env.NEXT_PUBLIC_CLOUDINARY_CLOUD_NAME,
  api_key: process.env.CLOUDINARY_API_KEY,
  api_secret: process.env.CLOUDINARY_API_SECRET,
});

// Configure Resend
const resend = new Resend(process.env.RESEND_API_KEY);

// --- RATE LIMITING STORAGE ---
const rateLimitMap = new Map<string, number[]>();
const RATE_LIMIT_WINDOW = 2 * 60 * 1000; // 2 minutes
const MAX_REQUESTS = 3; 

// 1. Define the strict validation schema with Zod
const BookingSchema = z.object({
  date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "Invalid date format"),
  time: z.enum(["10:00", "13:00", "16:00", "19:00"], { message: "Invalid time slot" }),
  
  // Strictly required fields
  name: z.string().min(1, "Full name is required").max(100, "Name is too long"),
  phone: z.string().min(1, "Phone number is required").max(20, "Invalid phone number"),
  email: z.string().min(1, "Email is required").email("Invalid email address"),
  
  // Optional field
  instagram: z.string().max(50).optional().nullable(),
});

type CloudinaryResponse = { secure_url: string };

export async function submitBooking(formData: FormData) {
  try {
    // --- SECURITY CHECK 1: RATE LIMITING ---
    const headersList = await headers();
    const ip = headersList.get("x-forwarded-for") || "unknown-ip";
    const now = Date.now();
    
    const requestTimes = rateLimitMap.get(ip) || [];
    const recentRequests = requestTimes.filter((t) => now - t < RATE_LIMIT_WINDOW);
    
    if (recentRequests.length >= MAX_REQUESTS) {
      return { success: false, error: "Too many booking attempts. Please try again in a few minutes." };
    }
    
    recentRequests.push(now);
    rateLimitMap.set(ip, recentRequests);

    // Extract raw data
    const rawData = {
      date: formData.get("date") as string,
      time: formData.get("time") as string,
      name: formData.get("name") as string,
      phone: formData.get("phone") as string,
      email: formData.get("email") as string,
      instagram: formData.get("instagram") as string,
    };

    const inspoFile = formData.get("inspoFile") as File | null;
    const paymentProofFile = formData.get("paymentProof") as File | null; // NEW

    // --- SECURITY CHECK 2: ZOD VALIDATION ---
    const validatedData = BookingSchema.safeParse(rawData);

    if (!validatedData.success) {
      const firstError = validatedData.error.issues[0].message;
      return { success: false, error: firstError };
    }

    const { date, time, name, phone, email, instagram } = validatedData.data;

    // --- VALIDATE PAYMENT PROOF (NEW) ---
    if (!paymentProofFile || paymentProofFile.size === 0) {
      return { success: false, error: "Payment screenshot is required." };
    }
    if (!paymentProofFile.type.startsWith("image/")) {
      return { success: false, error: "Payment screenshot must be an image." };
    }
    if (paymentProofFile.size > 5 * 1024 * 1024) {
      return { success: false, error: "Payment screenshot must be under 5MB." };
    }

    let inspoImageUrl = null;
    let paymentProofUrl = null;

    // --- UPLOAD INSPO FILE ---
    if (inspoFile && inspoFile.size > 0) {
      if (!inspoFile.type.startsWith("image/")) {
        return { success: false, error: "Inspo file must be an image." };
      }
      if (inspoFile.size > 5 * 1024 * 1024) {
        return { success: false, error: "Inspo image must be under 5MB." };
      }

      const arrayBuffer = await inspoFile.arrayBuffer();
      const buffer = Buffer.from(arrayBuffer);

      const uploadResponse = await new Promise<CloudinaryResponse>((resolve, reject) => {
        cloudinary.uploader.upload_stream(
          { folder: "glossy-lounge/inspo" },
          (error, result) => {
            if (error) reject(error);
            else resolve(result as CloudinaryResponse);
          }
        ).end(buffer);
      });

      inspoImageUrl = uploadResponse.secure_url;
    }

    // --- UPLOAD PAYMENT PROOF FILE (NEW) ---
    const paymentArrayBuffer = await paymentProofFile.arrayBuffer();
    const paymentBuffer = Buffer.from(paymentArrayBuffer);

    const paymentUploadResponse = await new Promise<CloudinaryResponse>((resolve, reject) => {
      cloudinary.uploader.upload_stream(
        { folder: "glossy-lounge/receipts" },
        (error, result) => {
          if (error) reject(error);
          else resolve(result as CloudinaryResponse);
        }
      ).end(paymentBuffer);
    });

    paymentProofUrl = paymentUploadResponse.secure_url;

    // Save to Supabase
    const supabase = createAdminClient();
    
    const { error } = await supabase.from("bookings").insert({
      client_name: name,
      client_phone: phone,
      client_email: email,
      client_instagram: instagram || null,
      appointment_date: date,
      appointment_time: time,
      payment_proof_url: paymentProofUrl, // NEW: Save the Cloudinary URL
      inspo_image_url: inspoImageUrl,
      status: "pending",
      deposit_amount: 200,
    });

    if (error) {
      console.error("Supabase Error:", error);
      return { success: false, error: "Failed to save booking. Please try again." };
    }

    // Send Email Notification to Admin
    try {
      await resend.emails.send({
        from: process.env.FROM_EMAIL || "onboarding@resend.dev", 
        to: process.env.ADMIN_EMAIL as string,
        subject: `New Booking: ${name} on ${date}`,
        html: adminBookingEmail({
          client_name: name,
          appointment_date: date,
          appointment_time: time,
          client_phone: phone,
          client_email: email,
          payment_proof_url: paymentProofUrl, // Pass the URL to your email template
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