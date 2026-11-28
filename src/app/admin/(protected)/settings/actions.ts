// src/app/admin/(protected)/settings/actions.ts
"use server";

import { createClient } from "@/lib/supabase/server";
import { revalidatePath } from "next/cache";
import { v2 as cloudinary } from "cloudinary";

// Configure Cloudinary
cloudinary.config({
  cloud_name: process.env.NEXT_PUBLIC_CLOUDINARY_CLOUD_NAME,
  api_key: process.env.CLOUDINARY_API_KEY,
  api_secret: process.env.CLOUDINARY_API_SECRET,
});

type CloudinaryResponse = { secure_url: string };

export async function updateSettings(formData: FormData) {
  const supabase = await createClient();

  // SECURITY CHECK
  const { data: { user } } = await supabase.auth.getUser();
  if (!user) {
    return { success: false, error: "Unauthorized" };
  }

  const maribank_name = formData.get("maribank_name") as string;
  const deposit_amount = parseFloat(formData.get("deposit_amount") as string);
  const open_time = formData.get("open_time") as string;
  const close_time = formData.get("close_time") as string;
  
  const qrFile = formData.get("maribank_qr") as File | null;
  
  // Get current settings to preserve the existing QR code if no new one is uploaded
  const { data: currentSettings } = await supabase
    .from("settings")
    .select("maribank_qr_url")
    .eq("id", 1)
    .single();

  let qrUrl = currentSettings?.maribank_qr_url || null;

  // Basic validation
  if (isNaN(deposit_amount) || deposit_amount < 0) {
    return { success: false, error: "Invalid deposit amount" };
  }

  // Upload new QR to Cloudinary if provided
  if (qrFile && qrFile.size > 0) {
    if (!qrFile.type.startsWith("image/")) {
      return { success: false, error: "QR Code must be an image file." };
    }
    if (qrFile.size > 5 * 1024 * 1024) {
      return { success: false, error: "QR Code image must be under 5MB." };
    }

    const arrayBuffer = await qrFile.arrayBuffer();
    const buffer = Buffer.from(arrayBuffer);

    try {
      const uploadResponse = await new Promise<CloudinaryResponse>((resolve, reject) => {
        cloudinary.uploader.upload_stream(
          { folder: "glossy-lounge/settings" },
          (error, result) => {
            if (error) reject(error);
            else resolve(result as CloudinaryResponse);
          }
        ).end(buffer);
      });
      qrUrl = uploadResponse.secure_url;
    } catch (uploadError) {
      console.error("Cloudinary upload failed:", uploadError);
      return { success: false, error: "Failed to upload QR code image." };
    }
  }

  // Update Supabase
  const { error } = await supabase
    .from("settings")
    .update({
      maribank_qr_url: qrUrl,
      maribank_name,
      deposit_amount,
      open_time,
      close_time,
    })
    .eq("id", 1);

  if (error) {
    return { success: false, error: error.message };
  }

  revalidatePath("/book");
  revalidatePath("/admin/settings");
  return { success: true };
}