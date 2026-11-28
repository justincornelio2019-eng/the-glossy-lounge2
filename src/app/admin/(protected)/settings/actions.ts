// src/app/admin/(protected)/settings/actions.ts
"use server";

import { createClient } from "@/lib/supabase/server";
import { revalidatePath } from "next/cache";

export async function updateSettings(formData: FormData) {
  const supabase = await createClient();

  const {
    data: { user },
  } = await supabase.auth.getUser();
  if (!user) return { success: false, error: "Unauthorized" };

  const depositRaw = formData.get("deposit_amount") as string;
  const open_time = (formData.get("open_time") as string || "").trim();
  const close_time = (formData.get("close_time") as string || "").trim();

  const deposit_amount = parseFloat(depositRaw);

  if (isNaN(deposit_amount) || deposit_amount < 0 || deposit_amount > 100000) {
    return { success: false, error: "Invalid deposit amount" };
  }

  const timeRegex = /^([01]\d|2[0-3]):[0-5]\d$/;
  if (!timeRegex.test(open_time) || !timeRegex.test(close_time)) {
    return { success: false, error: "Invalid operating hours format" };
  }

  if (open_time >= close_time) {
    return { success: false, error: "Opening time must be before closing time" };
  }

  const { error } = await supabase
    .from("settings")
    .update({ deposit_amount, open_time, close_time })
    .eq("id", 1);

  if (error) return { success: false, error: error.message };

  revalidatePath("/book");
  revalidatePath("/admin/settings");
  return { success: true };
}