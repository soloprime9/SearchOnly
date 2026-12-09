"use client";

import React, { useState, useRef, useEffect } from "react";
import axios from "axios";
import jwt from "jsonwebtoken";
import Link from "next/link";
import {
  UploadCloud,
  Film,
  Image as ImageIcon,
  Sparkles,
  CheckCircle2,
  AlertCircle,
  X,
  Layers,
  Hash,
  ArrowRight,
  MessageSquare,
  BarChart2,
  Plus,
  Trash2,
  Clock,
  Link as LinkIcon,
  Globe,
  ExternalLink,
  ShieldCheck,
  MapPin,
  Copy,
  Check,
  Edit3,
  Save,
  Camera,
  Loader2,
  User
} from "lucide-react";
import { playTap, playPop, playChime } from "@/utils/soundEffects";
import { triggerConfetti } from "@/utils/confetti";
import { toast } from "@/utils/toast";
import { getApiBase, getAuthHeaders, getWriteApiBases } from "@/utils/apiConfig";
import { POST_CATEGORIES as CATEGORIES, CREATOR_CATEGORIES } from "@/utils/categories";
import { isBlockedAdultOrSpam } from "@/utils/uploadModeration";
import { isPlayableShortPost } from "@/utils/postMediaUtils";
import { fetchLinkPreview, sanitizeLinkUrl } from "@/utils/linkPreview";
import { clearFeedCache } from "@/utils/feedCache";

// ─── Extract thumbnail + metadata from video in browser (Optimized for Free R2 Storage) ────
function extractVideoMeta(videoFile) {
  return new Promise((resolve, reject) => {
    const video = document.createElement("video");
    const url = URL.createObjectURL(videoFile);
    video.src = url;
    video.muted = true;
    video.playsInline = true;
    video.preload = "metadata";

    video.addEventListener("loadedmetadata", () => {
      video.currentTime = Math.min(2, video.duration * 0.1);
    });

    video.addEventListener("seeked", () => {
      // Top Platform Standard (YouTube/Instagram): Preserve natural aspect ratio (9:16 portrait, 16:9 landscape, etc.)
      const maxDim = 720;
      let w = video.videoWidth || 640;
      let h = video.videoHeight || 360;
      if (w > maxDim || h > maxDim) {
        if (w > h) {
          h = Math.round((h * maxDim) / w);
          w = maxDim;
        } else {
          w = Math.round((w * maxDim) / h);
          h = maxDim;
        }
      }
      const canvas = document.createElement("canvas");
      canvas.width = w;
      canvas.height = h;
      const ctx = canvas.getContext("2d");
      ctx.drawImage(video, 0, 0, w, h);

      const duration = Math.round(video.duration);
      if (duration > 90) {
        URL.revokeObjectURL(url);
        video.remove();
        return reject(new Error(`Video duration (${duration}s) exceeds the 90-second maximum limit for Shorts & Reels.`));
      }
      const resolution = `${video.videoWidth}x${video.videoHeight}`;

      canvas.toBlob(
        (blob) => {
          URL.revokeObjectURL(url);
          video.remove();
          if (!blob) return reject(new Error("Canvas toBlob failed"));
          resolve({ thumbnailBlob: blob, duration, resolution });
        },
        "image/jpeg",
        0.72
      );
    });

    video.addEventListener("error", () => {
      URL.revokeObjectURL(url);
      reject(new Error("Could not load video for thumbnail"));
    });

    video.load();
  });
}

// ─── Client-side Photo Compression (Reduces 10MB camera photos to ~180KB WebP) ────
function compressImageFile(file, maxDimension = 1440, quality = 0.78) {
  return new Promise((resolve) => {
    if (file.type === "image/gif" || file.type === "image/svg+xml") {
      return resolve(file);
    }
    const img = new Image();
    const url = URL.createObjectURL(file);
    img.src = url;
    img.onload = () => {
      URL.revokeObjectURL(url);
      let { width, height } = img;
      if (width > maxDimension || height > maxDimension) {
        if (width > height) {
          height = Math.round((height * maxDimension) / width);
          width = maxDimension;
        } else {
          width = Math.round((width * maxDimension) / height);
          height = maxDimension;
        }
      }
      const canvas = document.createElement("canvas");
      canvas.width = width;
      canvas.height = height;
      const ctx = canvas.getContext("2d");
      ctx.drawImage(img, 0, 0, width, height);

      canvas.toBlob(
        (blob) => {
          if (!blob || blob.size >= file.size) {
            return resolve(file);
          }
          const compressedFile = new File([blob], file.name.replace(/\.[^/.]+$/, ".jpg"), {
            type: "image/jpeg",
            lastModified: Date.now(),
          });
          resolve(compressedFile);
        },
        "image/jpeg",
        quality
      );
    };
    img.onerror = () => {
      URL.revokeObjectURL(url);
      resolve(file);
    };
  });
}

// ─── Upload a file directly to R2 using a presigned URL (via dev proxy on localhost) ────
async function uploadToR2(signedUrl, file, contentType, onProgress) {
  const isLocalBrowser =
    typeof window !== "undefined" &&
    (window.location.hostname === "localhost" || window.location.hostname === "127.0.0.1");

  const targetUrl = isLocalBrowser ? "/api/local-r2-proxy" : signedUrl;
  const headers = isLocalBrowser
    ? { "Content-Type": contentType, "x-r2-signed-url": signedUrl }
    : { "Content-Type": contentType };

  await axios.put(targetUrl, file, {
    headers,
    onUploadProgress: (e) => {
      if (onProgress && e.total) {
        onProgress(Math.round((e.loaded / e.total) * 100));
      }
    },
  });
}

const ALLOWED_VIDEO_TYPES = ["video/mp4", "video/webm", "video/ogg", "video/quicktime"];
const ALLOWED_IMAGE_TYPES = [
  "image/png", "image/jpeg", "image/jpg", "image/webp",
  "image/gif", "image/bmp", "image/svg+xml",
];

const STAGE_LABELS = {
  idle: "",
  validating: "Validating content...",
  thumbnail: "Generating HD preview...",
  signing: "Securing upload pipeline...",
  uploading_thumb: "Syncing thumbnail...",
  uploading_video: "Uploading video to cloud...",
  uploading_image: "Uploading image to cloud...",
  saving: "Publishing to FondPeace...",
  done: "Post published successfully!",
  error: "",
};

export default function UploadPost() {
  const [activeMode, setActiveMode] = useState("all"); // "all" | "link" | "discussion" | "article" | "poll"
  const [file, setFile] = useState(null);
  const [title, setTitle] = useState("");
  const [articleHeadline, setArticleHeadline] = useState("");
  const [linkUrl, setLinkUrl] = useState("");
  const [category, setCategory] = useState("Entertainment");
  const [preview, setPreview] = useState(null);
  const [isDragging, setIsDragging] = useState(false);
  const [stage, setStage] = useState("idle");
  const [progress, setProgress] = useState(0);
  const [errorMsg, setErrorMsg] = useState("");
  const [fileMeta, setFileMeta] = useState(null); // { duration, resolution, sizeMB, isVideo }
  const fileRef = useRef(null);

  // Poll state
  const [pollQuestion, setPollQuestion] = useState("");
  const [pollOptions, setPollOptions] = useState(["", ""]);
  const [pollDurationHours, setPollDurationHours] = useState(24);

  // Live Link Preview state
  const [linkPreviewData, setLinkPreviewData] = useState(null);
  const [fetchingLinkPreview, setFetchingLinkPreview] = useState(false);
  const [dismissedLinkUrl, setDismissedLinkUrl] = useState(null);
  const previewDebounceRef = useRef(null);
  const lastAutoFilledTitleRef = useRef("");

  // Post Geolocation state
  const [location, setLocation] = useState("");
  const [showLocationInput, setShowLocationInput] = useState(false);
  const [detectingLocation, setDetectingLocation] = useState(false);

  // Daily Video Limit state (Max 2 videos / 24 hours & 25MB max size)
  const [videoDailyStatus, setVideoDailyStatus] = useState(null);

  // Session-only recently uploaded posts tray (purely in-memory, 0 DB writes, auto-expires after 10 min or on refresh)
  const [recentPublished, setRecentPublished] = useState([]);
  const [copiedRecentKey, setCopiedRecentKey] = useState(null);

  // Logged-in Creator Identity + Inline Quick Update State
  const [loggedUser, setLoggedUser] = useState(null);
  const [profileLoading, setProfileLoading] = useState(true);
  const [showProfileEditor, setShowProfileEditor] = useState(false);
  const [savingProfile, setSavingProfile] = useState(false);
  const [uploadingProfileAvatar, setUploadingProfileAvatar] = useState(false);
  const [profileForm, setProfileForm] = useState({
    name: "",
    username: "",
    tagline: "",
    bio: "",
    category: "General",
    location: "",
    website: "",
    profilePicture: "",
  });
  const profileAvatarInputRef = useRef(null);

  useEffect(() => {
    const token = typeof window !== "undefined" ? localStorage.getItem("token") : null;
    if (!token) {
      setProfileLoading(false);
      return;
    }

    let decodedName = "";
    try {
      const dec = jwt.decode(token);
      if (dec && (!dec.exp || dec.exp * 1000 >= Date.now())) {
        decodedName = dec.username || "";
      }
    } catch (_) {}

    const applyProfileState = (u) => {
      if (!u) return;
      const rawPic = u.profilePicture || u.profilePic || u.avatar || "";
      const cleanPic = rawPic && rawPic !== "/Fondpeace.jpg" ? rawPic : "";
      const rawBio = u.bio && u.bio !== "Add About You" ? u.bio : "";
      const next = {
        _id: u._id || "",
        name: u.name || u.username || decodedName || "",
        username: u.username || decodedName || "",
        tagline: u.tagline || "",
        bio: rawBio,
        category: u.category || "General",
        location: u.location || u.city || "",
        website: u.website || "",
        profilePicture: cleanPic,
        isVerified: Boolean(u.isVerified || u.isEmailVerified),
      };
      setLoggedUser(next);
      setProfileForm({
        name: next.name,
        username: next.username,
        tagline: next.tagline,
        bio: next.bio,
        category: next.category,
        location: next.location,
        website: next.website,
        profilePicture: next.profilePicture,
      });
    };

    // Instant cached load
    if (decodedName) {
      try {
        const cached = localStorage.getItem(`fondpeace_profile_${decodedName.toLowerCase()}`);
        if (cached) applyProfileState(JSON.parse(cached));
      } catch (_) {}
    }

    const API = getApiBase();
    axios
      .get(`${API}/user/me`, { headers: { "x-auth-token": token, Authorization: `Bearer ${token}` } })
      .then((res) => {
        if (res.data?.success && res.data?.user) {
          applyProfileState(res.data.user);
        }
      })
      .catch(async () => {
        if (decodedName) {
          try {
            const pRes = await axios.get(`${API}/user/profile-public/${encodeURIComponent(decodedName)}`);
            if (pRes.data?.Profile?.user) applyProfileState(pRes.data.Profile.user);
          } catch (_) {}
        }
      })
      .finally(() => setProfileLoading(false));

    const onProfileUpdated = (e) => {
      if (e.detail) applyProfileState(e.detail);
    };
    window.addEventListener("user_profile_updated", onProfileUpdated);
    return () => window.removeEventListener("user_profile_updated", onProfileUpdated);
  }, []);

  const handleProfileAvatarUpload = async (imgFile) => {
    if (!imgFile || !imgFile.type.startsWith("image/")) {
      toast.error("Please select a valid image file (PNG, JPG, WEBP).");
      return;
    }
    const token = typeof window !== "undefined" ? localStorage.getItem("token") : null;
    if (!token) return toast.error("Please log in first.");

    setUploadingProfileAvatar(true);
    try {
      const compressed = await compressImageFile(imgFile, 800, 0.85);
      const API = getApiBase();
      const headers = { "x-auth-token": token, Authorization: `Bearer ${token}` };
      const { data: urlData } = await axios.post(
        `${API}/demo/presign-image`,
        {
          filename: compressed.name || `avatar-${Date.now()}.jpg`,
          contentType: compressed.type || "image/jpeg",
          fileSize: compressed.size,
        },
        { headers }
      );
      await uploadToR2(urlData.url, compressed, compressed.type || "image/jpeg");
      setProfileForm((prev) => ({ ...prev, profilePicture: urlData.publicUrl }));
      playPop();
      toast.success("Profile photo ready — click Save Profile to apply!");
    } catch (err) {
      toast.error(err.response?.data?.message || "Avatar upload failed.");
    } finally {
      setUploadingProfileAvatar(false);
    }
  };

  const handleSaveQuickProfile = async (e) => {
    if (e) e.preventDefault();
    const token = typeof window !== "undefined" ? localStorage.getItem("token") : null;
    if (!token) return toast.error("Please log in to update profile.");
    const cleanName = profileForm.name.trim();
    if (!cleanName) return toast.error("Display Name cannot be empty.");

    setSavingProfile(true);
    playTap();
    try {
      const API = getApiBase();
      const headers = {
        "x-auth-token": token,
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json",
      };
      const payload = {
        name: cleanName,
        username: profileForm.username || loggedUser?.username || "",
        tagline: profileForm.tagline.trim(),
        bio: profileForm.bio.trim(),
        category: profileForm.category || "General",
        location: profileForm.location.trim(),
        website: profileForm.website.trim(),
        profilePicture: profileForm.profilePicture.trim() || loggedUser?.profilePicture || "",
      };
      const res = await axios.put(`${API}/user/profile/update`, payload, { headers });
      const updatedUser = res.data?.user || payload;
      if (res.data?.token) {
        localStorage.setItem("token", res.data.token);
      }
      const handleKey = (updatedUser.username || payload.username || "").toLowerCase();
      if (handleKey) {
        try {
          const prevCached = JSON.parse(localStorage.getItem(`fondpeace_profile_${handleKey}`) || "{}");
          localStorage.setItem(`fondpeace_profile_${handleKey}`, JSON.stringify({ ...prevCached, ...payload }));
        } catch (_) {}
      }
      setLoggedUser((prev) => ({ ...(prev || {}), ...payload, isVerified: prev?.isVerified || false }));
      window.dispatchEvent(new CustomEvent("user_profile_updated", { detail: payload }));
      setShowProfileEditor(false);
      playChime();
      toast.success("Creator profile updated! ✨");
    } catch (err) {
      toast.error(err.response?.data?.message || "Could not update profile.");
    } finally {
      setSavingProfile(false);
    }
  };

  useEffect(() => {
    if (recentPublished.length === 0) return;
    const timer = setInterval(() => {
      const now = Date.now();
      setRecentPublished((prev) => prev.filter((item) => item.expiresAt > now));
    }, 15000);
    return () => clearInterval(timer);
  }, [recentPublished.length]);

  const recordSessionUpload = (createdPost, fallbackThumb = "") => {
    const id = createdPost?._id || createdPost?.id;
    if (!id) return;
    const isVid = isPlayableShortPost(createdPost);
    const route = "post";
    const origin =
      typeof window !== "undefined" && window.location.origin
        ? window.location.origin
        : "https://www.fondpeace.com";
    const shareUrl = `${origin}/${route}/${id}`;
    const falconspidoUrl = `https://www.falconspido.com/${route}/${id}`;
    const thumb =
      createdPost.thumbnail ||
      createdPost.linkPreview?.image ||
      (!isVid && createdPost.media ? createdPost.media : "") ||
      fallbackThumb ||
      "";
    setRecentPublished((prev) => [
      {
        _id: id,
        title: (createdPost.title || "Untitled Post").trim(),
        thumbnail: thumb,
        category: createdPost.category || category,
        isVideo: isVid,
        url: shareUrl,
        falconspidoUrl,
        expiresAt: Date.now() + 10 * 60 * 1000, // 10 minutes in memory
      },
      ...prev.filter((p) => p._id !== id),
    ]);
  };

  const handleCopyRecent = async (item, mode = "both") => {
    const text =
      mode === "falconspido"
        ? item.falconspidoUrl
        : mode === "url"
          ? item.url
          : `${item.title}\n${item.url}`;
    try {
      await navigator.clipboard.writeText(text);
      const key = `${item._id}_${mode}`;
      setCopiedRecentKey(key);
      playTap();
      toast.success(
        mode === "falconspido"
          ? "FalconSpido URL copied!"
          : mode === "url"
            ? "URL copied!"
            : "Title + URL copied!"
      );
      setTimeout(() => setCopiedRecentKey(null), 2000);
    } catch {
      toast.error("Could not copy to clipboard");
    }
  };

  useEffect(() => {
    const API = getApiBase();
    const token = typeof window !== "undefined" ? localStorage.getItem("token") : null;
    if (!token) return;
    axios
      .get(`${API}/demo/video-daily-status`, { headers: { "x-auth-token": token } })
      .then((res) => {
        if (res.data) setVideoDailyStatus(res.data);
      })
      .catch(() => { });
  }, []);

  const detectCurrentLocation = () => {
    if (typeof window === "undefined" || !navigator.geolocation) {
      toast.error("Geolocation is not supported by your browser");
      return;
    }
    playTap();
    setDetectingLocation(true);
    navigator.geolocation.getCurrentPosition(
      async (pos) => {
        try {
          const res = await axios.get(
            `https://nominatim.openstreetmap.org/reverse?format=json&lat=${pos.coords.latitude}&lon=${pos.coords.longitude}`
          );
          const addr = res.data?.address;
          const city = addr?.city || addr?.town || addr?.state_district || addr?.state || "Nearby";
          const country = addr?.country || "";
          const locStr = `${city}${country ? `, ${country}` : ""}`;
          setLocation(locStr);
          setShowLocationInput(true);
          toast.success(`Location set: 📍 ${locStr}`);
        } catch {
          setLocation("India");
          setShowLocationInput(true);
        } finally {
          setDetectingLocation(false);
        }
      },
      () => {
        setDetectingLocation(false);
        toast.error("Please allow location access to auto-detect.");
      },
      { timeout: 8000 }
    );
  };

  // Auto-detect URL in caption/thought and fetch live OpenGraph preview (skipped in dedicated Link Card mode)
  useEffect(() => {
    if (activeMode === "link") return;
    const urlMatch = (title || "").match(/https?:\/\/[^\s]+/i);
    if (!urlMatch) {
      if (linkPreviewData && !dismissedLinkUrl) {
        setLinkPreviewData(null);
      }
      return;
    }

    const detectedUrl = urlMatch[0];
    if (detectedUrl === dismissedLinkUrl) return;
    if (linkPreviewData && linkPreviewData.url === detectedUrl) return;

    if (previewDebounceRef.current) clearTimeout(previewDebounceRef.current);

    previewDebounceRef.current = setTimeout(async () => {
      setFetchingLinkPreview(true);
      try {
        const preview = await fetchLinkPreview(detectedUrl);
        if (preview) {
          setLinkPreviewData(preview);
        }
      } catch (_) {
        // Quiet failure if URL is not previewable
      } finally {
        setFetchingLinkPreview(false);
      }
    }, 500);

    return () => {
      if (previewDebounceRef.current) clearTimeout(previewDebounceRef.current);
    };
  }, [activeMode, title, dismissedLinkUrl, linkPreviewData]);

  function processFile(selectedFile) {
    if (!selectedFile) return;
    setErrorMsg("");
    setFileMeta(null);

    const isVideo = ALLOWED_VIDEO_TYPES.includes(selectedFile.type);
    const isImage = ALLOWED_IMAGE_TYPES.includes(selectedFile.type);

    if (!isVideo && !isImage) {
      playPop();
      if (fileRef.current) fileRef.current.value = "";
      return setErrorMsg("Invalid format. Please select an MP4, WebM, JPG, PNG, or WebP file.");
    }

    // ── Pre-check 1: Daily Video Upload Limit (Max 2 videos per day) ──
    if (isVideo && videoDailyStatus && videoDailyStatus.allowed === false) {
      playPop();
      if (fileRef.current) fileRef.current.value = "";
      return setErrorMsg(`⚠️ Daily Video Limit Reached: You have uploaded ${videoDailyStatus.uploadedToday} of ${videoDailyStatus.maxDaily} allowed videos today. You can still publish high-resolution photos, community discussions, articles, or polls today!`);
    }

    // ── Pre-check 2: Video Size Limit (Max 25MB for optimal speed & cloud storage) ──
    if (isVideo && selectedFile.size > 25 * 1024 * 1024) {
      playPop();
      if (fileRef.current) fileRef.current.value = "";
      return setErrorMsg(`⚠️ Video size (${(selectedFile.size / 1024 / 1024).toFixed(1)} MB) exceeds the 25MB limit. To ensure instant playback and smooth streaming, please select a video under 25MB.`);
    }

    if (isImage && selectedFile.size > 15 * 1024 * 1024) {
      playPop();
      if (fileRef.current) fileRef.current.value = "";
      return setErrorMsg(`⚠️ Image exceeds 15MB limit. Please select a photo under 15MB.`);
    }

    // ── Pre-check 2: Instant Duration Probe for Videos (Before uploading anything to R2) ──
    if (isVideo) {
      const videoProbe = document.createElement("video");
      const tempUrl = URL.createObjectURL(selectedFile);
      videoProbe.preload = "metadata";
      videoProbe.src = tempUrl;

      videoProbe.onloadedmetadata = () => {
        URL.revokeObjectURL(tempUrl);
        const duration = Math.round(videoProbe.duration);

        if (duration > 90) {
          playPop();
          if (fileRef.current) fileRef.current.value = "";
          setFile(null);
          setPreview(null);
          setFileMeta(null);
          return setErrorMsg(`⚠️ Video duration (${duration}s / ${Math.floor(duration / 60)}m ${duration % 60}s) exceeds the 90-second limit for Shorts & Reels. To protect our free cloud storage, please trim the video to 90 seconds or less.`);
        }

        setFileMeta({
          duration,
          resolution: `${videoProbe.videoWidth}x${videoProbe.videoHeight}`,
          sizeMB: (selectedFile.size / 1024 / 1024).toFixed(1),
          isVideo: true,
        });
        setFile(selectedFile);
        playTap();

        const reader = new FileReader();
        reader.onload = (e) => setPreview(e.target.result);
        reader.readAsDataURL(selectedFile);
      };

      videoProbe.onerror = () => {
        URL.revokeObjectURL(tempUrl);
        playPop();
        if (fileRef.current) fileRef.current.value = "";
        return setErrorMsg("Could not load video metadata. The file may be corrupt or encoded in an unsupported format.");
      };
      return;
    }

    // For images:
    setFileMeta({
      sizeMB: (selectedFile.size / 1024 / 1024).toFixed(1),
      isVideo: false,
    });
    setFile(selectedFile);
    playTap();

    const reader = new FileReader();
    reader.onload = (e) => setPreview(e.target.result);
    reader.readAsDataURL(selectedFile);
  }

  function handleFileChange(e) {
    processFile(e.target.files[0]);
  }

  function handleDragOver(e) {
    e.preventDefault();
    setIsDragging(true);
  }

  function handleDragLeave() {
    setIsDragging(false);
  }

  function handleDrop(e) {
    e.preventDefault();
    setIsDragging(false);
    processFile(e.dataTransfer.files[0]);
  }

  function clearSelectedFile() {
    setFile(null);
    setPreview(null);
    setFileMeta(null);
    if (fileRef.current) fileRef.current.value = "";
    playTap();
  }

  async function postWithCategoryFailover(path, bodyPayload, reqHeaders) {
    const cleanPath = path.startsWith("/") ? path : `/${path}`;
    const bases = getWriteApiBases();
    let lastError = null;
    for (let i = 0; i < bases.length; i += 1) {
      try {
        return await axios.post(`${bases[i]}${cleanPath}`, bodyPayload, { headers: reqHeaders });
      } catch (err) {
        lastError = err;
        const status = err?.response?.status;
        const msg = String(err?.response?.data?.error || err?.response?.data?.message || "");
        const isEnumMismatch = status === 500 && /category.*not a valid enum value/i.test(msg);
        if (!isEnumMismatch || i === bases.length - 1) {
          throw err;
        }
      }
    }
    throw lastError;
  }

  const handleAddPollOption = () => {
    if (pollOptions.length < 4) {
      playPop();
      setPollOptions([...pollOptions, ""]);
    }
  };

  const handleRemovePollOption = (idx) => {
    if (pollOptions.length > 2) {
      playPop();
      setPollOptions(pollOptions.filter((_, i) => i !== idx));
    }
  };

  const handlePollOptionChange = (text, idx) => {
    const updated = [...pollOptions];
    updated[idx] = text;
    setPollOptions(updated);
  };

  // Direct Link Card URL preview fetcher (Universal Scraper supporting YouTube, IMDb, News, X, Insta, FB, Blogs)
  const handleFetchDirectLinkPreview = async (rawUrl) => {
    const clean = sanitizeLinkUrl(rawUrl);
    if (!clean) {
      setLinkPreviewData(null);
      return;
    }
    setFetchingLinkPreview(true);
    try {
      const preview = await fetchLinkPreview(clean);
      if (preview) {
        setLinkPreviewData(preview);
        setDismissedLinkUrl(null);
        setTitle((prev) => {
          if (!prev.trim() || prev === lastAutoFilledTitleRef.current || activeMode === "link") {
            lastAutoFilledTitleRef.current = preview.title || "";
            return preview.title || "";
          }
          return prev;
        });
      }
    } catch {
      // ignore preview failure; user can still publish the link
    } finally {
      setFetchingLinkPreview(false);
    }
  };

  async function handleSubmit(e) {
    e.preventDefault();
    setErrorMsg("");

    const hasFile = !!file;
    const hasText = !!title.trim();
    const isPoll = activeMode === "poll";
    const isLink = activeMode === "link";
    const hasPoll = isPoll && !!pollQuestion.trim();
    const hasLink = isLink && !!linkUrl.trim();

    // Universal validation: Platform accepts Text, Media, Link, or Poll!
    if (!hasFile && !hasText && !hasPoll && !hasLink) {
      playPop();
      return setErrorMsg("Please write a caption, paste a link, select a photo/video, or add a poll question.");
    }

    if (isLink && !linkUrl.trim()) {
      playPop();
      return setErrorMsg("Please paste a valid YouTube or website link.");
    }

    if (isPoll) {
      const validOpts = pollOptions.filter((o) => o.trim().length > 0);
      if (validOpts.length < 2) {
        playPop();
        return setErrorMsg("Poll must have at least 2 non-empty options.");
      }
    }

    // Community Safety & Anti-Spam Blocklist
    const moderationCheckText = `${articleHeadline} ${title} ${linkUrl} ${linkPreviewData?.title || ""} ${pollQuestion} ${pollOptions.join(" ")}`;
    if (isBlockedAdultOrSpam(moderationCheckText)) {
      playPop();
      const msg = "Explicit adult, MMS, or spam link content is not allowed under FondPeace Community Guidelines.";
      setErrorMsg(msg);
      toast.error(msg);
      return;
    }

    const token = typeof window !== "undefined" ? localStorage.getItem("token") : null;
    if (!token) {
      toast.error("Please login to create a post");
      return (window.location.href = "/login");
    }

    const API = getApiBase();
    const headers = { "x-auth-token": token, Authorization: `Bearer ${token}` };
    const isVideo = file && ALLOWED_VIDEO_TYPES.includes(file.type);
    playTap();

    try {
      // ─── CASE 1: Link Card, Pure Text / Discussion, Article, or Poll (No file upload needed) ───
      if (!hasFile) {
        setStage("saving");
        const extractedTags = (title.match(/#\w+/g) || []).map((t) => t.replace("#", ""));

        let payload = {
          title: title.trim() || (isPoll ? pollQuestion.trim() : isLink ? (linkPreviewData?.title || linkUrl.trim()) : "Community Discussion"),
          category,
          tags: extractedTags,
          mediaType: isLink ? "link" : "text",
        };

        if (isLink) {
          const cleanLinkUrl = linkUrl.trim();
          const resolvedLinkTitle = title.trim() || linkPreviewData?.title || cleanLinkUrl;
          payload.title = resolvedLinkTitle;
          payload.mediaType = "link";
          payload.mtype = "link";
          if (linkPreviewData) {
            payload.linkPreview = linkPreviewData;
            if (linkPreviewData.image) {
              payload.thumbnail = linkPreviewData.image;
            }
          } else {
            payload.linkPreview = {
              url: cleanLinkUrl,
              title: resolvedLinkTitle,
              domain: (() => {
                try {
                  return new URL(cleanLinkUrl).hostname.replace(/^www\./, "");
                } catch {
                  return "external";
                }
              })(),
            };
          }
        } else if (isPoll) {
          payload.title = pollQuestion.trim() + (title.trim() ? `\n\n${title.trim()}` : "");
          payload.poll = {
            question: pollQuestion.trim(),
            options: pollOptions.filter((o) => o.trim().length > 0).map((opt) => ({ optionText: opt.trim() })),
            durationHours: pollDurationHours,
          };
        } else if (activeMode === "article") {
          payload.title = articleHeadline.trim()
            ? `${articleHeadline.trim()}\n\n${title.trim()}`
            : title.trim();
          payload.postType = "article";
        }

        if (!isLink && linkPreviewData) {
          payload.linkPreview = linkPreviewData;
        }

        if (location.trim()) {
          payload.location = location.trim();
        }

        const createRes = await postWithCategoryFailover("/post/create", payload, headers);
        const created = createRes.data?.post || createRes.data;
        recordSessionUpload(
          created?._id ? created : { ...payload, _id: created?._id },
          linkPreviewData?.image || ""
        );
      }

      // ─── CASE 2: Video Upload via Presigned R2 Pipeline ───
      else if (isVideo) {
        setStage("thumbnail");
        setProgress(0);
        let thumbnailBlob, duration, resolution;
        try {
          ({ thumbnailBlob, duration, resolution } = await extractVideoMeta(file));
        } catch (metaErr) {
          playPop();
          setStage("idle");
          return setErrorMsg(metaErr.message || "Could not process video. FondPeace limit is 90 seconds.");
        }

        if (duration > 90) {
          playPop();
          setStage("idle");
          return setErrorMsg(`Video duration (${duration}s) exceeds the 90-second maximum limit for Shorts & Reels.`);
        }

        const thumbnailFile = thumbnailBlob
          ? new File([thumbnailBlob], "thumbnail.jpg", { type: "image/jpeg" })
          : null;

        setStage("signing");
        const { data: urls } = await axios.post(
          `${API}/demo/presign`,
          {
            video: {
              filename: file.name,
              contentType: file.type,
              fileSize: file.size,
            },
            thumbnail: {
              contentType: "image/jpeg",
              fileSize: thumbnailFile ? thumbnailFile.size : 1,
            },
          },
          { headers }
        );

        if (thumbnailFile) {
          setStage("uploading_thumb");
          await uploadToR2(urls.thumbUpload.url, thumbnailFile, "image/jpeg");
        }

        setStage("uploading_video");
        setProgress(0);
        await uploadToR2(urls.videoUpload.url, file, file.type, setProgress);

        setStage("saving");
        const extractedTags = (title.match(/#\w+/g) || []).map((t) => t.replace("#", ""));
        const confirmVidRes = await postWithCategoryFailover(
          "/demo/confirm",
          {
            title: title.trim() || `${category} Video`,
            category,
            tags: extractedTags.join(","),
            videoKey: urls.videoUpload.key,
            videoUrl: urls.videoUpload.publicUrl,
            thumbnailKey: urls.thumbUpload.key,
            thumbnailUrl: thumbnailFile ? urls.thumbUpload.publicUrl : urls.videoUpload.publicUrl,
            mediaType: file.type,
            fileSize: file.size,
            duration,
            resolution,
            location: location.trim() || undefined,
            linkPreview: linkPreviewData || undefined,
          },
          headers
        );
        const createdVid = confirmVidRes.data?.post || confirmVidRes.data;
        recordSessionUpload(
          createdVid,
          thumbnailFile ? urls.thumbUpload.publicUrl : ""
        );
      }

      // ─── CASE 3: Photo Upload via Presigned R2 Pipeline (Optimized for Free R2 Storage) ───
      else {
        setStage("validating");
        // Compress client-side to keep R2 bucket storage well within the free tier (saves 85%+ storage)
        const uploadFile = await compressImageFile(file, 1440, 0.78);

        setStage("signing");
        const { data: urlData } = await axios.post(
          `${API}/demo/presign-image`,
          {
            filename: uploadFile.name,
            contentType: uploadFile.type,
            fileSize: uploadFile.size,
          },
          { headers }
        );

        setStage("uploading_image");
        setProgress(0);
        await uploadToR2(urlData.url, uploadFile, uploadFile.type, setProgress);

        setStage("saving");
        const extractedTags = (title.match(/#\w+/g) || []).map((t) => t.replace("#", ""));
        const confirmImgRes = await postWithCategoryFailover(
          "/demo/confirm",
          {
            title: title.trim() || `${category} Photo`,
            category,
            tags: extractedTags.join(","),
            imageKey: urlData.key,
            imageUrl: urlData.publicUrl,
            mediaType: uploadFile.type,
            fileSize: uploadFile.size,
            location: location.trim() || undefined,
            linkPreview: linkPreviewData || undefined,
          },
          headers
        );
        const createdImg = confirmImgRes.data?.post || confirmImgRes.data;
        recordSessionUpload(createdImg, urlData.publicUrl);
      }

      setStage("done");
      setProgress(0);
      clearFeedCache();
      playChime();
      triggerConfetti();
      toast.success("Post published successfully! 🎉");

      if (isVideo) {
        setVideoDailyStatus((prev) => {
          if (!prev) return null;
          const newUploaded = prev.uploadedToday + 1;
          return {
            ...prev,
            uploadedToday: newUploaded,
            remaining: Math.max(0, prev.maxDaily - newUploaded),
            allowed: newUploaded < prev.maxDaily,
          };
        });
      }

      // Reset form
      setFile(null);
      setTitle("");
      setLinkUrl("");
      setPreview(null);
      setPollQuestion("");
      setPollOptions(["", ""]);
      setCategory("Entertainment");
      setLinkPreviewData(null);
      setDismissedLinkUrl(null);
      if (fileRef.current) fileRef.current.value = "";

    } catch (error) {
      console.error("❌ [Upload Error]", error);
      setStage("error");
      setProgress(0);
      playPop();
      if (error.response) {
        const msg =
          error.response.data?.error ||
          error.response.data?.message ||
          `HTTP ${error.response.status}`;
        setErrorMsg(`Server Error (${error.response.status}): ${msg}`);
      } else {
        setErrorMsg(
          `Upload failed (${error.message || "Network Error"}). Check local server CMD logs and retry.`
        );
      }
    }
  }

  const isBusy = !["idle", "done", "error"].includes(stage);
  const isVideo = file && ALLOWED_VIDEO_TYPES.includes(file.type);
  const isImage = file && ALLOWED_IMAGE_TYPES.includes(file.type);
  const detectedTags = title.match(/#\w+/g) || [];

  const hasContentToPublish =
    !!file ||
    !!title.trim() ||
    (activeMode === "link" && !!linkUrl.trim()) ||
    (activeMode === "poll" && !!pollQuestion.trim()) ||
    (activeMode === "article" && (!!articleHeadline.trim() || !!title.trim()));

  return (
    <div className="w-full max-w-3xl mx-auto py-8 sm:py-12 px-3 sm:px-4">
      {/* Container Card */}
      <div className="relative p-6 sm:p-10 rounded-3xl bg-[var(--bg-surface)] backdrop-blur-2xl border border-[var(--border-subtle)] shadow-[0_16px_50px_rgba(0,0,0,0.4)] transition-colors duration-200">

        {/* Ambient Top Glow */}
        <div className="absolute top-0 left-1/2 -translate-x-1/2 w-64 h-32 bg-blue-600/15 rounded-full blur-3xl pointer-events-none" />

        {/* Header */}
        <div className="text-center mb-5 relative z-10">
          <div className="inline-flex items-center gap-2 px-3.5 py-1.5 rounded-full bg-blue-950/50 border border-blue-800/60 text-blue-400 text-xs font-bold mb-3 shadow-sm">
            <Sparkles className="w-3.5 h-3.5" />
            <span>FondPeace Creator Studio</span>
          </div>
          <h1 className="text-2xl sm:text-4xl font-black tracking-tight text-white">
            Create &amp; Share
          </h1>
          <p className="text-xs sm:text-sm text-zinc-400 mt-1.5 max-w-md mx-auto">
            Share short videos, photos, community discussions, or write long-form articles with zero restrictions.
          </p>
        </div>

        {/* Logged-In Creator Identity & Inline Quick Profile Editor (Trust + Bio + Category) */}
        {!profileLoading && (
          loggedUser ? (
            <div className="mb-6 p-4 rounded-2xl bg-[var(--bg-surface-elevated)] border border-[var(--border-subtle)] relative z-10 shadow-sm">
              <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
                <div className="flex items-start gap-3 min-w-0">
                  <Link href={`/profile/${encodeURIComponent(loggedUser.username)}`} className="shrink-0">
                    {loggedUser.profilePicture ? (
                      <img
                        src={loggedUser.profilePicture}
                        alt={loggedUser.name || loggedUser.username}
                        className="w-12 h-12 rounded-full object-cover ring-2 ring-blue-500/40 bg-zinc-900"
                      />
                    ) : (
                      <div className="w-12 h-12 rounded-full bg-gradient-to-tr from-blue-600 to-indigo-600 flex items-center justify-center text-white font-black text-lg ring-2 ring-blue-500/30">
                        {(loggedUser.username?.[0] || loggedUser.name?.[0] || "C").toUpperCase()}
                      </div>
                    )}
                  </Link>
                  <div className="min-w-0 flex-1">
                    <div className="flex items-center gap-1.5 flex-wrap">
                      <Link
                        href={`/profile/${encodeURIComponent(loggedUser.username)}`}
                        className="text-sm font-black text-[var(--text-primary)] hover:underline truncate"
                      >
                        {loggedUser.name || loggedUser.username}
                      </Link>
                      {loggedUser.isVerified && (
                        <ShieldCheck className="w-4 h-4 text-blue-500 shrink-0" title="Verified Creator" />
                      )}
                      <span className="text-xs font-semibold text-[var(--text-secondary)]">
                        @{loggedUser.username}
                      </span>
                      <span className="px-2 py-0.5 rounded-full text-[10.5px] font-bold bg-blue-500/15 text-blue-400 border border-blue-500/25">
                        {loggedUser.category || "General"}
                      </span>
                    </div>
                    <p className="text-xs text-[var(--text-secondary)] mt-1 line-clamp-2 leading-relaxed">
                      {loggedUser.bio
                        ? loggedUser.bio
                        : "Add a creator bio, photo & niche category to build audience & Google author trust."}
                    </p>
                    {(loggedUser.location || loggedUser.website) && (
                      <div className="flex items-center gap-3 mt-1 text-[11px] text-zinc-400 flex-wrap">
                        {loggedUser.location && <span>📍 {loggedUser.location}</span>}
                        {loggedUser.website && (
                          <span className="truncate max-w-[200px]">
                            🌐 {loggedUser.website.replace(/^https?:\/\//i, "")}
                          </span>
                        )}
                      </div>
                    )}
                  </div>
                </div>

                <div className="flex items-center gap-2 shrink-0 flex-wrap">
                  <button
                    type="button"
                    onClick={() => {
                      playTap();
                      setShowProfileEditor((v) => !v);
                    }}
                    className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-xl bg-blue-600/15 hover:bg-blue-600/25 text-blue-400 border border-blue-500/30 text-xs font-bold transition cursor-pointer"
                  >
                    <Edit3 className="w-3.5 h-3.5" />
                    <span>{showProfileEditor ? "Close Editor" : "Update Profile"}</span>
                  </button>
                  <Link
                    href="/user/update"
                    className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-xl bg-white/5 hover:bg-white/10 text-zinc-300 border border-white/10 text-xs font-semibold transition"
                    title="Open full profile update page (/user/update)"
                  >
                    <span>Full Settings</span>
                    <ExternalLink className="w-3 h-3" />
                  </Link>
                </div>
              </div>

              {showProfileEditor && (
                <div className="mt-4 pt-4 border-t border-[var(--border-subtle)] space-y-3">
                  <div className="flex items-center gap-3 flex-wrap">
                    <div className="relative">
                      {profileForm.profilePicture ? (
                        <img
                          src={profileForm.profilePicture}
                          alt="Avatar preview"
                          className="w-14 h-14 rounded-full object-cover border border-white/20 bg-zinc-900"
                        />
                      ) : (
                        <div className="w-14 h-14 rounded-full bg-zinc-800 border border-white/15 flex items-center justify-center text-zinc-400">
                          <User className="w-6 h-6" />
                        </div>
                      )}
                    </div>
                    <div className="flex-1 min-w-[200px] space-y-1.5">
                      <div className="flex items-center gap-2 flex-wrap">
                        <button
                          type="button"
                          onClick={() => profileAvatarInputRef.current?.click()}
                          disabled={uploadingProfileAvatar}
                          className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-xl bg-zinc-800 hover:bg-zinc-700 text-white text-xs font-bold border border-white/10 cursor-pointer disabled:opacity-50"
                        >
                          {uploadingProfileAvatar ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Camera className="w-3.5 h-3.5" />}
                          <span>{uploadingProfileAvatar ? "Uploading..." : "Change Photo"}</span>
                        </button>
                        <input
                          ref={profileAvatarInputRef}
                          type="file"
                          accept="image/*"
                          className="hidden"
                          onChange={(e) => {
                            const f = e.target.files?.[0];
                            if (f) handleProfileAvatarUpload(f);
                            e.target.value = "";
                          }}
                        />
                        <input
                          type="url"
                          value={profileForm.profilePicture}
                          onChange={(e) => setProfileForm((p) => ({ ...p, profilePicture: e.target.value }))}
                          placeholder="Or paste avatar image URL..."
                          className="flex-1 min-w-[160px] px-2.5 py-1.5 rounded-xl bg-zinc-900 border border-white/10 text-xs text-white placeholder-zinc-500 focus:outline-none focus:border-blue-500"
                        />
                      </div>
                    </div>
                  </div>

                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
                    <div>
                      <label className="block text-[11px] font-bold text-zinc-400 mb-1">Display Name</label>
                      <input
                        type="text"
                        value={profileForm.name}
                        onChange={(e) => setProfileForm((p) => ({ ...p, name: e.target.value }))}
                        className="w-full px-3 py-2 rounded-xl bg-zinc-900 border border-white/10 text-xs sm:text-sm text-white focus:outline-none focus:border-blue-500"
                        placeholder="Your name"
                      />
                    </div>
                    <div>
                      <label className="block text-[11px] font-bold text-zinc-400 mb-1">Creator Niche Category</label>
                      <select
                        value={profileForm.category}
                        onChange={(e) => setProfileForm((p) => ({ ...p, category: e.target.value }))}
                        className="w-full px-3 py-2 rounded-xl bg-zinc-900 border border-white/10 text-xs sm:text-sm text-white focus:outline-none focus:border-blue-500"
                      >
                        {CREATOR_CATEGORIES.map((c) => (
                          <option key={c} value={c}>{c}</option>
                        ))}
                      </select>
                    </div>
                  </div>

                  <div>
                    <label className="block text-[11px] font-bold text-zinc-400 mb-1">Bio / About You</label>
                    <textarea
                      rows={2}
                      value={profileForm.bio}
                      onChange={(e) => setProfileForm((p) => ({ ...p, bio: e.target.value }))}
                      placeholder="Tell viewers & search engines what you create..."
                      className="w-full px-3 py-2 rounded-xl bg-zinc-900 border border-white/10 text-xs sm:text-sm text-white placeholder-zinc-500 focus:outline-none focus:border-blue-500 resize-none"
                    />
                  </div>

                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
                    <div>
                      <label className="block text-[11px] font-bold text-zinc-400 mb-1">Location</label>
                      <input
                        type="text"
                        value={profileForm.location}
                        onChange={(e) => setProfileForm((p) => ({ ...p, location: e.target.value }))}
                        placeholder="e.g. Delhi, India"
                        className="w-full px-3 py-2 rounded-xl bg-zinc-900 border border-white/10 text-xs text-white placeholder-zinc-500 focus:outline-none focus:border-blue-500"
                      />
                    </div>
                    <div>
                      <label className="block text-[11px] font-bold text-zinc-400 mb-1">Website / Channel URL</label>
                      <input
                        type="url"
                        value={profileForm.website}
                        onChange={(e) => setProfileForm((p) => ({ ...p, website: e.target.value }))}
                        placeholder="https://..."
                        className="w-full px-3 py-2 rounded-xl bg-zinc-900 border border-white/10 text-xs text-white placeholder-zinc-500 focus:outline-none focus:border-blue-500"
                      />
                    </div>
                  </div>

                  <div className="flex items-center justify-end gap-2 pt-1">
                    <button
                      type="button"
                      onClick={() => setShowProfileEditor(false)}
                      className="px-3 py-1.5 rounded-xl bg-white/5 hover:bg-white/10 text-zinc-300 text-xs font-semibold cursor-pointer"
                    >
                      Cancel
                    </button>
                    <button
                      type="button"
                      onClick={handleSaveQuickProfile}
                      disabled={savingProfile}
                      className="inline-flex items-center gap-1.5 px-4 py-1.5 rounded-xl bg-emerald-600 hover:bg-emerald-500 text-white text-xs font-bold shadow-sm cursor-pointer disabled:opacity-50"
                    >
                      {savingProfile ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Save className="w-3.5 h-3.5" />}
                      <span>{savingProfile ? "Saving..." : "Save Profile"}</span>
                    </button>
                  </div>
                </div>
              )}
            </div>
          ) : (
            <div className="mb-6 p-3.5 rounded-2xl bg-blue-950/25 border border-blue-800/30 flex items-center justify-between gap-3 relative z-10">
              <div className="text-xs text-zinc-300">
                <strong className="text-white">Sign in</strong> to display your Creator Profile, Bio &amp; Category on uploads.
              </div>
              <Link
                href="/login?redirect=/upload"
                className="px-3.5 py-1.5 rounded-xl bg-blue-600 hover:bg-blue-500 text-white text-xs font-bold shrink-0"
              >
                Login
              </Link>
            </div>
          )
        )}

        {/* Post Type Selector Tabs */}
        <div className="flex flex-wrap items-center justify-center gap-1.5 p-1.5 bg-[var(--bg-subtle)] border border-[var(--border-subtle)] rounded-2xl mb-6 relative z-10">
          {[
            { id: "all", label: "🌟 Media", desc: "Photo, Video or Text" },
            { id: "link", label: "🔗 Link Card", desc: "YouTube or Web Link" },
            { id: "discussion", label: "💭 Discussion", desc: "Thoughts & questions" },
            { id: "article", label: "📝 Article / Blog", desc: "Dev.to & Substack style" },
            { id: "poll", label: "📊 Voting Poll", desc: "Interactive community poll" },
          ].map((tab) => (
            <button
              key={tab.id}
              type="button"
              onClick={() => {
                playTap();
                setActiveMode(tab.id);
                setErrorMsg("");
              }}
              className={`flex-1 min-w-[110px] py-2 px-2.5 rounded-xl text-xs sm:text-sm font-bold transition-all cursor-pointer ${activeMode === tab.id
                ? tab.id === "link"
                  ? "bg-emerald-600 text-white shadow-sm"
                  : "bg-blue-600 text-white shadow-sm"
                : "text-[var(--text-secondary)] hover:text-[var(--text-primary)] hover:bg-[var(--bg-surface-hover)]"
                }`}
            >
              {tab.label}
            </button>
          ))}
        </div>

        {/* Form */}
        <form onSubmit={handleSubmit} className="space-y-6 relative z-10">

          {/* LINK CARD SECTION: Dedicated URL Paste & Live Preview (supporting YouTube, IMDb, News, X, Insta, FB, Blogs) */}
          {activeMode === "link" && (
            <div className="p-4 sm:p-5 rounded-3xl bg-[var(--bg-surface-elevated)] border border-emerald-500/40 space-y-3 shadow-md">
              <div className="flex items-center justify-between">
                <label className="block text-xs font-bold text-emerald-600 dark:text-emerald-400 uppercase tracking-wider">
                  YouTube or Website URL *
                </label>
                {linkPreviewData && (
                  <span className="text-[11px] font-semibold text-emerald-600 dark:text-emerald-400 bg-emerald-500/10 px-2 py-0.5 rounded-full border border-emerald-500/20 flex items-center gap-1">
                    <CheckCircle2 className="w-3 h-3 text-emerald-500" />
                    Preview Ready
                  </span>
                )}
              </div>
              <div className="flex items-center gap-2">
                <div className="relative flex-1 flex items-center">
                  <input
                    type="url"
                    value={linkUrl}
                    onChange={(e) => {
                      const val = e.target.value;
                      setLinkUrl(val);
                      if (previewDebounceRef.current) clearTimeout(previewDebounceRef.current);
                      previewDebounceRef.current = setTimeout(() => {
                        handleFetchDirectLinkPreview(val);
                      }, 450);
                    }}
                    onPaste={(e) => {
                      e.preventDefault();
                      const pasted = e.clipboardData?.getData("text") || "";
                      if (pasted) {
                        const cleanPasted = sanitizeLinkUrl(pasted);
                        const target = cleanPasted || pasted.trim();
                        setLinkUrl(target);
                        handleFetchDirectLinkPreview(target);
                      }
                    }}
                    placeholder="https://youtu.be/... or https://example.com/article"
                    disabled={isBusy}
                    className="w-full p-3.5 pr-9 rounded-2xl bg-[var(--bg-subtle)] border border-emerald-500/40 text-[var(--text-primary)] placeholder-[var(--text-muted)] text-sm focus:outline-none focus:border-emerald-500 focus:ring-2 focus:ring-emerald-500/25 transition-all"
                  />
                  {linkUrl.trim() && (
                    <button
                      type="button"
                      onClick={() => {
                        setLinkUrl("");
                        setLinkPreviewData(null);
                        if (title === lastAutoFilledTitleRef.current) {
                          setTitle("");
                          lastAutoFilledTitleRef.current = "";
                        }
                      }}
                      className="absolute right-3 text-[var(--text-muted)] hover:text-rose-500 p-1 cursor-pointer transition-colors"
                      title="Clear URL"
                    >
                      <X className="w-4 h-4" />
                    </button>
                  )}
                </div>
                {fetchingLinkPreview ? (
                  <div className="w-6 h-6 border-2 border-emerald-500 border-t-transparent rounded-full animate-spin shrink-0 mx-2" />
                ) : linkUrl.trim() ? (
                  <button
                    type="button"
                    onClick={() => handleFetchDirectLinkPreview(linkUrl)}
                    className="px-4 py-3 bg-emerald-600 hover:bg-emerald-500 text-white rounded-xl text-xs font-bold shadow-md transition-all shrink-0 cursor-pointer active:scale-95"
                    title="Refresh Preview"
                  >
                    Fetch
                  </button>
                ) : null}
              </div>
              <p className="text-[11px] text-[var(--text-secondary)]">
                Paste any YouTube video, article, blog, IMDb, Instagram, X, or news link — thumbnail & rich preview card load automatically.
              </p>

              {/* LIVE PREVIEW LOADING SKELETON */}
              {fetchingLinkPreview && (
                <div className="mt-3 p-4 rounded-2xl bg-emerald-500/10 border border-emerald-500/30 flex items-center gap-3 animate-pulse text-xs text-emerald-600 dark:text-emerald-400 font-semibold">
                  <div className="w-4 h-4 border-2 border-emerald-500 border-t-transparent rounded-full animate-spin shrink-0" />
                  <span>Fetching live preview card (title, image & domain)...</span>
                </div>
              )}

              {/* LIVE PREVIEW CARD EMBEDDED DIRECTLY IN LINK SECTION */}
              {linkPreviewData && (
                <div className="mt-3 rounded-2xl overflow-hidden border border-emerald-500/30 bg-[var(--bg-surface-elevated)] shadow-lg group transition-all">
                  <div className="flex items-center justify-between px-3.5 py-2.5 bg-[var(--bg-subtle)] border-b border-[var(--border-subtle)] text-xs font-bold text-[var(--text-primary)]">
                    <span className="flex items-center gap-2 truncate">
                      {linkPreviewData.favicon ? (
                        <img
                          src={linkPreviewData.favicon}
                          alt=""
                          className="w-4 h-4 rounded shrink-0 object-contain"
                          onError={(e) => {
                            e.currentTarget.style.display = "none";
                          }}
                        />
                      ) : (
                        <Globe className="w-4 h-4 text-emerald-500 shrink-0" />
                      )}
                      <span className="truncate">{linkPreviewData.siteName || linkPreviewData.domain || "Web Link"}</span>
                    </span>
                    <button
                      type="button"
                      onClick={() => {
                        playPop();
                        setDismissedLinkUrl(linkPreviewData.url);
                        setLinkPreviewData(null);
                        if (title === lastAutoFilledTitleRef.current) {
                          setTitle("");
                          lastAutoFilledTitleRef.current = "";
                        }
                      }}
                      className="text-[var(--text-muted)] hover:text-rose-500 transition-colors p-1 cursor-pointer"
                      title="Remove Link Preview"
                    >
                      <X className="w-4 h-4" />
                    </button>
                  </div>

                  {linkPreviewData.image ? (
                    <div className="w-full max-h-64 overflow-hidden bg-black/95 flex items-center justify-center relative">
                      <img
                        src={linkPreviewData.image}
                        alt={linkPreviewData.title}
                        className="w-full max-h-64 object-contain group-hover:scale-101 transition-transform duration-300"
                        onError={(e) => {
                          e.currentTarget.parentElement.style.display = "none";
                        }}
                      />
                    </div>
                  ) : (
                    <div className="w-full py-6 px-4 bg-[var(--bg-subtle)] border-b border-[var(--border-subtle)] flex items-center justify-center gap-3">
                      {linkPreviewData.favicon ? (
                        <img src={linkPreviewData.favicon} alt="" className="w-8 h-8 rounded-full object-contain" />
                      ) : (
                        <Globe className="w-8 h-8 text-emerald-500" />
                      )}
                      <span className="text-sm font-bold text-[var(--text-primary)] tracking-wide uppercase">
                        {linkPreviewData.siteName || linkPreviewData.domain}
                      </span>
                    </div>
                  )}

                  <div className="p-4 space-y-1.5">
                    <h4 className="font-bold text-sm sm:text-base text-[var(--text-primary)] line-clamp-2 leading-snug">
                      {linkPreviewData.title}
                    </h4>
                    {linkPreviewData.description && (
                      <p className="text-xs sm:text-sm text-[var(--text-secondary)] line-clamp-3 leading-relaxed">
                        {linkPreviewData.description}
                      </p>
                    )}
                    <div className="pt-1.5 text-[11px] text-emerald-600 dark:text-emerald-400 font-semibold flex items-center gap-1.5 truncate">
                      <ExternalLink className="w-3.5 h-3.5 shrink-0" />
                      <span className="truncate">{linkPreviewData.url}</span>
                    </div>
                  </div>
                </div>
              )}
            </div>
          )}

          {/* MEDIA SECTION: Visible when in 'all' mode */}
          {activeMode === "all" && (
            <div>
              <div className="flex items-center justify-between mb-2">
                <div className="flex items-center gap-2 flex-wrap">
                  <label className="text-xs font-bold text-gray-700 dark:text-gray-300 uppercase tracking-wider">
                    Attach Photo / Video <span className="text-gray-400 font-normal capitalize">(Optional)</span>
                  </label>
                  {videoDailyStatus && (
                    <span
                      className={`inline-flex items-center gap-1 px-2.5 py-0.5 rounded-full text-[10.5px] font-bold border transition-colors ${videoDailyStatus.allowed
                        ? "bg-emerald-500/10 text-emerald-400 border-emerald-500/20"
                        : "bg-amber-500/10 text-amber-400 border-amber-500/20"
                        }`}
                      title="Daily video upload limit is 2 videos per 24 hours"
                    >
                      <Film className="w-3 h-3" />
                      <span>{videoDailyStatus.uploadedToday}/{videoDailyStatus.maxDaily} Videos Today</span>
                    </span>
                  )}
                </div>
                {file && (
                  <button
                    type="button"
                    onClick={clearSelectedFile}
                    className="text-xs text-rose-500 hover:underline flex items-center gap-1"
                  >
                    <X className="w-3.5 h-3.5" /> Remove file
                  </button>
                )}
              </div>

              {/* Informative limit reached notice */}
              {videoDailyStatus && !videoDailyStatus.allowed && !file && (
                <div className="mb-3 p-3 rounded-2xl bg-amber-500/10 border border-amber-500/20 text-amber-200 text-xs flex items-start gap-2.5">
                  <AlertCircle className="w-4 h-4 text-amber-400 shrink-0 mt-0.5" />
                  <div>
                    <span className="font-bold text-amber-300">Daily Video Limit (2/2): </span>
                    You have shared 2 videos today. Photo, Community Discussion, Article & Poll uploads are still completely open!
                  </div>
                </div>
              )}

              {!preview ? (
                <div
                  onDragOver={handleDragOver}
                  onDragLeave={handleDragLeave}
                  onDrop={handleDrop}
                  onClick={() => fileRef.current?.click()}
                  className={`relative border-2 border-dashed rounded-3xl p-6 sm:p-8 flex flex-col items-center justify-center text-center cursor-pointer transition-all ${isDragging
                    ? "border-blue-500 bg-blue-50/50 dark:bg-blue-950/20 scale-[0.99]"
                    : "border-black/15 dark:border-white/15 hover:border-blue-500/50 hover:bg-black/[0.02] dark:hover:bg-white/[0.02]"
                    }`}
                >
                  <input
                    ref={fileRef}
                    type="file"
                    accept={[...ALLOWED_VIDEO_TYPES, ...ALLOWED_IMAGE_TYPES].join(",")}
                    onChange={handleFileChange}
                    className="hidden"
                    disabled={isBusy}
                  />
                  <div className="w-12 h-12 rounded-2xl bg-gradient-to-tr from-blue-600 to-indigo-600 text-white flex items-center justify-center shadow-lg shadow-blue-500/25 mb-3">
                    <UploadCloud className="w-6 h-6" />
                  </div>
                  <h3 className="text-sm sm:text-base font-bold text-white">
                    Drop photo or video here, or <span className="text-blue-400 underline">browse</span>
                  </h3>
                  <p className="text-xs text-zinc-400 mt-1 max-w-sm">
                    Videos up to 90s & 25MB (Max 2 videos/day) • Photos up to 15MB • 100% Free Cloud Storage
                  </p>
                </div>
              ) : (
                <div className="relative rounded-3xl overflow-hidden bg-black/90 border border-black/10 dark:border-white/10 shadow-md">
                  <button
                    type="button"
                    onClick={clearSelectedFile}
                    disabled={isBusy}
                    className="absolute top-3 right-3 z-20 w-8 h-8 rounded-full bg-black/70 hover:bg-black text-white flex items-center justify-center transition-colors shadow-lg"
                  >
                    <X className="w-4 h-4" />
                  </button>

                  <div className="relative aspect-video max-h-80 w-full flex items-center justify-center overflow-hidden">
                    {isVideo ? (
                      <video
                        src={preview}
                        controls
                        muted
                        playsInline
                        className="w-full h-full object-contain"
                      />
                    ) : (
                      <img
                        src={preview}
                        alt="Upload Preview"
                        className="w-full h-full object-contain"
                      />
                    )}
                  </div>

                  {file && (
                    <div className="px-4 py-3 bg-zinc-950/90 backdrop-blur-md flex flex-col sm:flex-row sm:items-center justify-between gap-2 text-xs text-gray-300 border-t border-white/10">
                      <div className="flex items-center gap-2 truncate">
                        {isVideo ? <Film className="w-4 h-4 text-pink-400 shrink-0" /> : <ImageIcon className="w-4 h-4 text-blue-400 shrink-0" />}
                        <span className="truncate font-medium">{file.name}</span>
                        <span className="text-gray-400 shrink-0 font-mono text-[11px]">
                          ({(file.size / 1024 / 1024).toFixed(1)} MB)
                        </span>
                      </div>

                      {fileMeta?.isVideo ? (
                        <div className="flex items-center gap-1.5 shrink-0">
                          <span className="inline-flex items-center gap-1 px-2.5 py-1 rounded-lg bg-emerald-500/15 border border-emerald-500/30 text-emerald-300 text-[11px] font-semibold">
                            <Clock className="w-3 h-3" />
                            {fileMeta.duration}s / 90s max
                          </span>
                          <span className="inline-flex items-center gap-1 px-2.5 py-1 rounded-lg bg-blue-500/15 border border-blue-500/30 text-blue-300 text-[11px] font-semibold">
                            <ShieldCheck className="w-3 h-3" />
                            R2 Safe ({fileMeta.sizeMB}MB / 50MB)
                          </span>
                        </div>
                      ) : (
                        <div className="flex items-center gap-1.5 shrink-0">
                          <span className="inline-flex items-center gap-1 px-2.5 py-1 rounded-lg bg-emerald-500/15 border border-emerald-500/30 text-emerald-300 text-[11px] font-semibold">
                            <Sparkles className="w-3 h-3" />
                            Client Auto-Compressed (~180KB)
                          </span>
                        </div>
                      )}
                    </div>
                  )}
                </div>
              )}

              {/* R2 Cloud Storage Safeguard Note */}
              <div className="mt-2.5 flex items-center gap-2 px-3 py-1.5 rounded-xl bg-blue-500/5 dark:bg-blue-400/5 border border-blue-500/15 text-[11px] text-gray-500 dark:text-gray-400">
                <ShieldCheck className="w-3.5 h-3.5 text-blue-500 shrink-0" />
                <span>
                  <strong>Cloudflare R2 Free Shield Active:</strong> Reels capped at 90s & 50MB, images compressed on-device. Zero cost & unlimited views!
                </span>
              </div>
            </div>
          )}

          {/* POLL BUILDER SECTION: Visible when in 'poll' mode */}
          {activeMode === "poll" && (
            <div className="p-5 rounded-2xl bg-indigo-50/50 dark:bg-indigo-950/20 border border-indigo-200/60 dark:border-indigo-800/40 space-y-4">
              <div className="flex items-center gap-2 text-sm font-bold text-indigo-700 dark:text-indigo-400">
                <BarChart2 className="w-4 h-4" />
                <span>Create Interactive Poll</span>
              </div>

              <div>
                <label className="block text-xs font-semibold text-gray-600 dark:text-gray-400 mb-1">
                  Poll Question *
                </label>
                <input
                  type="text"
                  value={pollQuestion}
                  onChange={(e) => setPollQuestion(e.target.value)}
                  placeholder="Ask the community a question..."
                  className="w-full p-3 rounded-xl bg-white dark:bg-zinc-900 border border-black/10 dark:border-white/10 text-sm focus:outline-none focus:border-indigo-500"
                />
              </div>

              <div className="space-y-2">
                <label className="block text-xs font-semibold text-gray-600 dark:text-gray-400">
                  Voting Options (2 to 4)
                </label>
                {pollOptions.map((opt, i) => (
                  <div key={i} className="flex items-center gap-2">
                    <span className="text-xs font-bold text-gray-400 w-5 text-center">{i + 1}.</span>
                    <input
                      type="text"
                      value={opt}
                      onChange={(e) => handlePollOptionChange(e.target.value, i)}
                      placeholder={`Option ${i + 1}`}
                      className="flex-1 p-2.5 rounded-xl bg-white dark:bg-zinc-900 border border-black/10 dark:border-white/10 text-sm focus:outline-none focus:border-indigo-500"
                    />
                    {pollOptions.length > 2 && (
                      <button
                        type="button"
                        onClick={() => handleRemovePollOption(i)}
                        className="text-gray-400 hover:text-rose-500 p-1"
                      >
                        <Trash2 className="w-4 h-4" />
                      </button>
                    )}
                  </div>
                ))}

                {pollOptions.length < 4 && (
                  <button
                    type="button"
                    onClick={handleAddPollOption}
                    className="inline-flex items-center gap-1 text-xs font-bold text-indigo-600 dark:text-indigo-400 hover:underline mt-1"
                  >
                    <Plus className="w-3.5 h-3.5" /> Add Option
                  </button>
                )}
              </div>

              <div className="flex items-center justify-between pt-2 border-t border-indigo-100 dark:border-indigo-900/40">
                <span className="text-xs text-gray-500 flex items-center gap-1">
                  <Clock className="w-3.5 h-3.5" /> Poll Duration:
                </span>
                <select
                  value={pollDurationHours}
                  onChange={(e) => setPollDurationHours(Number(e.target.value))}
                  className="text-xs font-bold bg-white dark:bg-zinc-900 p-1.5 rounded-lg border border-gray-200 dark:border-zinc-700"
                >
                  <option value={24}>24 Hours</option>
                  <option value={72}>3 Days</option>
                  <option value={168}>7 Days</option>
                </select>
              </div>
            </div>
          )}

          {/* Caption / Title / Thought Content Textarea */}
          <div>
            {/* Article Headline Input (Dev.to / Substack Style) */}
            {activeMode === "article" && (
              <div className="mb-4">
                <label className="block text-xs font-bold text-[var(--text-secondary)] uppercase tracking-wider mb-2">
                  Article Headline / Title (H1) *
                </label>
                <input
                  type="text"
                  value={articleHeadline}
                  onChange={(e) => setArticleHeadline(e.target.value)}
                  placeholder="e.g. The Complete Guide to Building Modern Web Apps in 2026"
                  className="w-full p-3.5 rounded-2xl bg-[var(--bg-subtle)] border border-[var(--border-subtle)] text-[var(--text-primary)] placeholder-[var(--text-muted)] focus:outline-none focus:border-blue-500 focus:ring-2 focus:ring-blue-500/20 text-base font-bold transition-all"
                />
              </div>
            )}

            <div className="flex items-center justify-between mb-2">
              <label className="block text-xs font-bold text-[var(--text-secondary)] uppercase tracking-wider">
                {activeMode === "article"
                  ? "Article Body / Story Content *"
                  : activeMode === "link"
                    ? "Caption / Headline & Thoughts (Optional)"
                    : activeMode === "discussion"
                      ? "Discussion Thought & Details *"
                      : activeMode === "poll"
                        ? "Additional Context / Note (Optional)"
                        : file ? "Caption & Hashtags (Optional)" : "Discussion Thought / Caption *"}
              </label>
              <div className="flex items-center gap-2">
                {activeMode === "link" && linkPreviewData?.title && title !== linkPreviewData.title && (
                  <button
                    type="button"
                    onClick={() => {
                      setTitle(linkPreviewData.title);
                      lastAutoFilledTitleRef.current = linkPreviewData.title;
                    }}
                    className="text-[11px] text-emerald-600 dark:text-emerald-400 font-bold bg-emerald-500/10 hover:bg-emerald-500/20 px-2.5 py-0.5 rounded-full border border-emerald-500/30 transition-all flex items-center gap-1 cursor-pointer active:scale-95"
                    title="Copy preview headline into caption"
                  >
                    <span>✨ Use Link Title</span>
                  </button>
                )}
                {activeMode === "article" && (
                  <span className="text-[11px] text-blue-400 font-bold bg-blue-950/40 px-2.5 py-0.5 rounded-full border border-blue-800/40">
                    📖 {title.trim().split(/\s+/).filter(Boolean).length} words
                  </span>
                )}
              </div>
            </div>

            <textarea
              value={title}
              onChange={(e) => setTitle(e.target.value)}
              placeholder={
                activeMode === "article"
                  ? "Write your detailed article, technical guide, or thought here... Supports multi-paragraph stories with headings and links."
                  : activeMode === "link"
                    ? "Write a short headline + 2-3 lines about this YouTube video or link (first line becomes headline)..."
                    : activeMode === "discussion"
                      ? "Share your insight, debate, or question with the community... Add #hashtags for visibility!"
                      : activeMode === "poll"
                        ? "Add any extra details or background context about this poll..."
                        : "Write a caption for your video or photo (first line becomes headline, extra lines show below)..."
              }
              rows={activeMode === "article" ? 8 : activeMode === "discussion" ? 5 : 3}
              disabled={isBusy}
              className="w-full p-4 rounded-2xl bg-[var(--bg-subtle)] border border-[var(--border-subtle)] text-[var(--text-primary)] placeholder-[var(--text-muted)] focus:outline-none focus:border-blue-500 focus:ring-2 focus:ring-blue-500/20 resize-none text-sm sm:text-base leading-relaxed transition-all"
            />
            {detectedTags.length > 0 && (
              <div className="flex flex-wrap gap-1.5 mt-2">
                <span className="text-[11px] font-semibold text-gray-400 flex items-center gap-1">
                  <Hash className="w-3 h-3 text-blue-500" />
                  Detected:
                </span>
                {detectedTags.map((tag, i) => (
                  <span
                    key={i}
                    className="text-[11px] font-bold px-2 py-0.5 rounded-full bg-blue-50 dark:bg-blue-950/40 text-blue-600 dark:text-blue-400 border border-blue-200/50 dark:border-blue-800/50"
                  >
                    {tag}
                  </span>
                ))}
              </div>
            )}

            {/* Live Interactive Link Preview Card (X / Twitter Style in Caption for Discussion/Article/Media modes) */}
            {activeMode !== "link" && fetchingLinkPreview && (
              <div className="mt-3 p-3.5 rounded-2xl bg-blue-50/70 dark:bg-blue-950/30 border border-blue-200/50 dark:border-blue-800/40 flex items-center gap-2.5 text-xs text-blue-600 dark:text-blue-400 font-medium animate-pulse">
                <div className="w-3.5 h-3.5 border-2 border-blue-600 border-t-transparent rounded-full animate-spin shrink-0" />
                <span>Fetching live web link preview...</span>
              </div>
            )}

            {activeMode !== "link" && linkPreviewData && (
              <div className="mt-3 relative rounded-2xl overflow-hidden border border-blue-200/60 dark:border-blue-800/50 bg-white dark:bg-zinc-900 shadow-sm group">
                <div className="flex items-center justify-between px-3.5 py-2 bg-blue-50/80 dark:bg-blue-950/40 border-b border-blue-100 dark:border-blue-900/30 text-[11px] font-bold text-blue-700 dark:text-blue-300">
                  <span className="flex items-center gap-1.5 truncate">
                    <Globe className="w-3.5 h-3.5 text-blue-500 shrink-0" />
                    <span>Live Preview: {linkPreviewData.siteName || "External Link"}</span>
                  </span>
                  <button
                    type="button"
                    onClick={() => {
                      playPop();
                      setDismissedLinkUrl(linkPreviewData.url);
                      setLinkPreviewData(null);
                    }}
                    className="text-gray-400 hover:text-rose-500 transition-colors p-0.5 cursor-pointer"
                    title="Remove Link Preview"
                  >
                    <X className="w-4 h-4" />
                  </button>
                </div>

                <div className="flex flex-col sm:flex-row">
                  {linkPreviewData.image && (
                    <div className="w-full sm:w-44 h-32 sm:h-auto shrink-0 bg-black/10 overflow-hidden">
                      <img
                        src={linkPreviewData.image}
                        alt={linkPreviewData.title}
                        className="w-full h-full object-cover"
                        onError={(e) => {
                          e.currentTarget.parentElement.style.display = "none";
                        }}
                      />
                    </div>
                  )}
                  <div className="p-3.5 flex-1 min-w-0">
                    <h4 className="font-bold text-sm text-gray-900 dark:text-white line-clamp-2 leading-snug">
                      {linkPreviewData.title}
                    </h4>
                    {linkPreviewData.description && (
                      <p className="text-xs text-gray-500 dark:text-gray-400 line-clamp-2 mt-1 leading-relaxed">
                        {linkPreviewData.description}
                      </p>
                    )}
                    <div className="mt-2 text-[11px] text-blue-600 dark:text-blue-400 font-semibold flex items-center gap-1">
                      <ExternalLink className="w-3 h-3 shrink-0" />
                      <span className="truncate">{linkPreviewData.url}</span>
                    </div>
                  </div>
                </div>
              </div>
            )}
          </div>

          {/* Location Tagging Input */}
          <div className="p-3.5 rounded-2xl bg-black/[0.02] dark:bg-white/[0.03] border border-black/10 dark:border-white/10">
            <div className="flex items-center justify-between mb-2">
              <div className="flex items-center gap-2">
                <MapPin className="w-4 h-4 text-rose-500 shrink-0" />
                <span className="text-xs font-bold text-gray-700 dark:text-gray-300">
                  Tag Location <span className="text-gray-400 font-normal">(Optional)</span>
                </span>
              </div>
              <button
                type="button"
                onClick={detectCurrentLocation}
                disabled={detectingLocation || isBusy}
                className="text-xs font-bold text-blue-600 dark:text-blue-400 hover:underline flex items-center gap-1 cursor-pointer disabled:opacity-50"
              >
                {detectingLocation ? (
                  <>
                    <span className="w-3 h-3 border-2 border-blue-600 border-t-transparent rounded-full animate-spin" />
                    <span>Detecting GPS...</span>
                  </>
                ) : (
                  <span>🎯 Auto-Detect GPS</span>
                )}
              </button>
            </div>

            <div className="relative">
              <input
                type="text"
                value={location}
                onChange={(e) => setLocation(e.target.value)}
                placeholder="e.g. Mumbai, Maharashtra or New Delhi, India"
                disabled={isBusy}
                className="w-full p-2.5 pr-8 rounded-xl bg-zinc-900 border border-white/10 text-xs sm:text-sm text-white placeholder-zinc-400 focus:outline-none focus:border-rose-500"
              />
              {location && (
                <button
                  type="button"
                  onClick={() => {
                    playTap();
                    setLocation("");
                  }}
                  className="absolute right-2.5 top-1/2 -translate-y-1/2 text-zinc-400 hover:text-rose-500 p-0.5 cursor-pointer"
                  title="Clear location"
                >
                  <X className="w-3.5 h-3.5" />
                </button>
              )}
            </div>
          </div>

          {/* Category Dropdown */}
          <div>
            <div className="flex items-center justify-between gap-2 mb-2">
              <label className="block text-xs font-bold text-zinc-300 uppercase tracking-wider">
                Category ({CATEGORIES.length} Niches)
              </label>
              {loggedUser?.category && loggedUser.category !== "General" && category !== loggedUser.category && CATEGORIES.includes(loggedUser.category) && (
                <button
                  type="button"
                  onClick={() => {
                    playTap();
                    setCategory(loggedUser.category);
                  }}
                  className="text-[11px] font-bold text-blue-400 hover:underline cursor-pointer"
                >
                  Use my profile niche ({loggedUser.category})
                </button>
              )}
            </div>
            <div className="relative">
              <select
                value={category}
                onChange={(e) => setCategory(e.target.value)}
                disabled={isBusy}
                className="w-full p-3.5 pr-10 rounded-2xl bg-zinc-900 border border-white/10 text-white focus:outline-none focus:border-blue-500 text-sm font-medium appearance-none cursor-pointer"
              >
                {CATEGORIES.map((c) => (
                  <option key={c} value={c} className="bg-zinc-900 text-white">
                    {c}
                  </option>
                ))}
              </select>
              <div className="pointer-events-none absolute inset-y-0 right-4 flex items-center text-gray-400 text-xs">
                ▼
              </div>
            </div>
          </div>

          {/* Progress Indicator */}
          {(stage === "uploading_video" || stage === "uploading_image") && (
            <div className="p-4 rounded-2xl bg-blue-50/50 dark:bg-blue-950/20 border border-blue-200/50 dark:border-blue-800/40">
              <div className="flex items-center justify-between text-xs font-bold text-blue-600 dark:text-blue-400 mb-2">
                <span>{STAGE_LABELS[stage]}</span>
                <span>{progress}%</span>
              </div>
              <div className="h-2.5 w-full bg-black/10 dark:bg-white/10 rounded-full overflow-hidden">
                <div
                  className="h-full bg-gradient-to-r from-blue-600 to-emerald-500 rounded-full transition-all duration-300"
                  style={{ width: `${progress}%` }}
                />
              </div>
            </div>
          )}

          {/* Stage status label */}
          {stage !== "idle" && stage !== "uploading_video" && stage !== "uploading_image" && STAGE_LABELS[stage] && (
            <div className="flex items-center gap-2 text-xs font-semibold text-blue-600 dark:text-blue-400">
              <div className="w-3.5 h-3.5 border-2 border-current border-t-transparent rounded-full animate-spin" />
              <span>{STAGE_LABELS[stage]}</span>
            </div>
          )}

          {/* Error Banner */}
          {errorMsg && (
            <div className="p-3.5 rounded-2xl bg-rose-50 dark:bg-rose-950/30 border border-rose-200 dark:border-rose-900/50 text-rose-600 dark:text-rose-400 text-xs flex items-center gap-2">
              <AlertCircle className="w-4 h-4 shrink-0" />
              <span>{errorMsg}</span>
            </div>
          )}

          {/* Submit Button */}
          <button
            type="submit"
            disabled={isBusy || !hasContentToPublish}
            className="w-full py-4 rounded-2xl bg-gradient-to-r from-blue-600 via-indigo-600 to-blue-700 hover:from-blue-700 hover:to-indigo-700 text-white font-bold text-base shadow-lg shadow-blue-500/25 transition-all disabled:opacity-50 disabled:cursor-not-allowed active:scale-[0.99] flex items-center justify-center gap-2"
          >
            {isBusy ? (
              <div className="flex items-center gap-2">
                <div className="w-4 h-4 border-2 border-white border-t-transparent rounded-full animate-spin" />
                <span>{STAGE_LABELS[stage] || "Publishing..."}</span>
              </div>
            ) : (
              <>
                <span>
                  {isVideo
                    ? "Publish Video Reel 🎬"
                    : isImage
                      ? "Publish Photo 📸"
                      : activeMode === "link"
                        ? "Publish Link Card 🔗"
                        : activeMode === "poll"
                          ? "Publish Community Poll 📊"
                          : "Publish Discussion 💬"}
                </span>
                <ArrowRight className="w-4 h-4" />
              </>
            )}
          </button>
        </form>
      </div>

      {/* Session-Only Just Published Quick-Copy Tray (0 DB writes, auto-clears in 10 min or on refresh) */}
      {recentPublished.length > 0 && (
        <div className="mt-6 p-5 sm:p-6 rounded-3xl bg-[var(--bg-surface)] border border-emerald-500/30 shadow-xl space-y-3.5">
          <div className="flex items-center justify-between gap-2">
            <div className="flex items-center gap-2">
              <CheckCircle2 className="w-4 h-4 text-emerald-400" />
              <h2 className="text-sm sm:text-base font-extrabold text-white">
                Just Published ({recentPublished.length})
              </h2>
              <span className="text-[10.5px] font-semibold text-zinc-400 bg-white/5 px-2 py-0.5 rounded-full">
                Auto-clears in 10 min
              </span>
            </div>
            <button
              type="button"
              onClick={() => setRecentPublished([])}
              className="text-xs font-semibold text-zinc-400 hover:text-white cursor-pointer"
            >
              Clear
            </button>
          </div>

          <div className="space-y-2.5">
            {recentPublished.map((item) => (
              <div
                key={item._id}
                className="flex flex-col gap-3 p-3.5 rounded-2xl bg-white/[0.03] border border-white/10 hover:border-emerald-500/40 transition-colors"
              >
                <div className="flex items-center gap-3 min-w-0">
                  {item.thumbnail ? (
                    <img
                      src={item.thumbnail}
                      alt={item.title}
                      className="w-14 h-14 rounded-xl object-cover shrink-0 border border-white/10 bg-black"
                    />
                  ) : (
                    <div className="w-14 h-14 rounded-xl bg-blue-600/20 border border-blue-500/30 flex items-center justify-center shrink-0 text-blue-400">
                      {item.isVideo ? <Film className="w-6 h-6" /> : <LinkIcon className="w-5 h-5" />}
                    </div>
                  )}
                  <div className="min-w-0 flex-1 space-y-0.5">
                    <div className="flex items-center gap-1.5">
                      <span className="text-[10px] font-bold uppercase tracking-wider px-2 py-0.5 rounded-full bg-emerald-500/15 text-emerald-400 border border-emerald-500/25">
                        /post/
                      </span>
                      <span className="text-[10px] text-zinc-400 font-semibold truncate">
                        {item.category}
                      </span>
                    </div>
                    <p className="text-xs sm:text-sm font-bold text-white line-clamp-1">
                      {item.title}
                    </p>
                    <p className="text-[11px] text-blue-400 truncate font-mono">
                      {item.url}
                    </p>
                    <p className="text-[11px] text-amber-300/90 truncate font-mono">
                      {item.falconspidoUrl}
                    </p>
                  </div>
                </div>

                <div className="flex flex-wrap items-center gap-2">
                  <button
                    type="button"
                    onClick={() => handleCopyRecent(item, "both")}
                    className={`inline-flex items-center gap-1.5 px-3 py-2 rounded-xl text-xs font-bold transition cursor-pointer ${copiedRecentKey === `${item._id}_both`
                      ? "bg-emerald-500 text-white"
                      : "bg-blue-600 hover:bg-blue-700 text-white"
                      }`}
                  >
                    {copiedRecentKey === `${item._id}_both` ? (
                      <Check className="w-3.5 h-3.5" />
                    ) : (
                      <Copy className="w-3.5 h-3.5" />
                    )}
                    <span>
                      {copiedRecentKey === `${item._id}_both` ? "Copied!" : "Copy Title + URL"}
                    </span>
                  </button>

                  <button
                    type="button"
                    onClick={() => handleCopyRecent(item, "url")}
                    className={`inline-flex items-center gap-1.5 px-2.5 py-2 rounded-xl text-xs font-semibold transition cursor-pointer ${copiedRecentKey === `${item._id}_url`
                      ? "bg-emerald-500 text-white"
                      : "bg-white/10 hover:bg-white/15 text-zinc-200"
                      }`}
                    title="Copy FondPeace URL for GSC"
                  >
                    {copiedRecentKey === `${item._id}_url` ? (
                      <Check className="w-3.5 h-3.5" />
                    ) : (
                      <LinkIcon className="w-3.5 h-3.5" />
                    )}
                    <span>{copiedRecentKey === `${item._id}_url` ? "Copied!" : "FondPeace URL"}</span>
                  </button>

                  <button
                    type="button"
                    onClick={() => handleCopyRecent(item, "falconspido")}
                    className={`inline-flex items-center gap-1.5 px-2.5 py-2 rounded-xl text-xs font-semibold transition cursor-pointer ${copiedRecentKey === `${item._id}_falconspido`
                      ? "bg-emerald-500 text-white"
                      : "bg-amber-500/20 hover:bg-amber-500/30 text-amber-200 border border-amber-400/30"
                      }`}
                    title="Copy FalconSpido URL for GSC"
                  >
                    {copiedRecentKey === `${item._id}_falconspido` ? (
                      <Check className="w-3.5 h-3.5" />
                    ) : (
                      <Copy className="w-3.5 h-3.5" />
                    )}
                    <span>
                      {copiedRecentKey === `${item._id}_falconspido` ? "Copied!" : "FalconSpido URL"}
                    </span>
                  </button>

                  <a
                    href={item.url}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="p-2 rounded-xl bg-white/10 hover:bg-white/15 text-zinc-200 transition"
                    title="Open FondPeace post"
                  >
                    <ExternalLink className="w-3.5 h-3.5" />
                  </a>

                  <a
                    href={item.falconspidoUrl}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="p-2 rounded-xl bg-amber-500/15 hover:bg-amber-500/25 text-amber-200 border border-amber-400/25 transition"
                    title="Open FalconSpido post"
                  >
                    <Globe className="w-3.5 h-3.5" />
                  </a>
                </div>
              </div>
            ))}
          </div>
        </div>
      )}
    </div>
  );
}
