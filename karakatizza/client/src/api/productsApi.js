import { adminFetch } from "./auth";

export const API_BASE_URL =
  import.meta.env.VITE_API_URL || "https://karakatizza-production.up.railway.app";

export function getImageUrl(image, options = {}) {
  if (!image) return "";

  const { width = 600, height = 600, crop = "fit" } = options;

  if (image.startsWith("http")) {
    if (image.includes("/image/upload/")) {
      return image.replace(
        "/image/upload/",
        `/image/upload/f_auto,q_auto,w_${width},h_${height},c_${crop}/`
      );
    }

    return image;
  }

  return `${API_BASE_URL}${image}`;
}

export async function getProducts(isAdmin = false) {
  const query = isAdmin ? "?admin=1" : "";
  const url = `${API_BASE_URL}/products${query}${query ? "&" : "?"}ts=${Date.now()}`;

  const res = isAdmin ? await adminFetch(url) : await fetch(url, { cache: "no-store" });

  const text = await res.text();

  let data;
  try {
    data = JSON.parse(text);
  } catch {
    throw new Error(`Сервер повернув не JSON: ${text.slice(0, 120)}`);
  }

  if (!res.ok) {
    throw new Error(data.message || "Не вдалося отримати товари");
  }

  return data;
}

export async function createProduct(formData) {
  const res = await adminFetch(`${API_BASE_URL}/products`, {
    method: "POST",
    body: formData,
  });

  const text = await res.text();

  let data;
  try {
    data = JSON.parse(text);
  } catch {
    throw new Error(`Сервер повернув не JSON: ${text.slice(0, 120)}`);
  }

  if (!res.ok) {
    throw new Error(data.message || "Не вдалося створити товар");
  }

  return data;
}

export async function updateProduct(id, formData) {
  const res = await adminFetch(`${API_BASE_URL}/products/${id}`, {
    method: "PUT",
    body: formData,
  });

  const text = await res.text();

  let data;
  try {
    data = JSON.parse(text);
  } catch {
    throw new Error(`Сервер повернув не JSON: ${text.slice(0, 120)}`);
  }

  if (!res.ok) {
    throw new Error(data.message || "Не вдалося оновити товар");
  }

  return data;
}

export async function deleteProduct(id) {
  const res = await adminFetch(`${API_BASE_URL}/products/${id}`, {
    method: "DELETE",
  });

  const text = await res.text();

  let data;
  try {
    data = JSON.parse(text);
  } catch {
    throw new Error(`Сервер повернув не JSON: ${text.slice(0, 120)}`);
  }

  if (!res.ok) {
    throw new Error(data.message || "Не вдалося видалити товар");
  }

  return data;
}

async function catalogRequest(path,{admin=false,data}={}) {
  const request=admin?adminFetch:fetch;
  const response=await request(`${API_BASE_URL}/catalog/${path}`,{
    method:data===undefined?'GET':'POST',cache:'no-store',
    headers:data===undefined?{}:{'Content-Type':'application/json'},
    ...(data===undefined?{}:{body:JSON.stringify(data)}),
  });
  if(response.status===404&&data===undefined)return null;
  const result=await response.json().catch(()=>null);
  if(!response.ok)throw new Error(result?.message||'Не вдалося виконати операцію каталогу');
  return result;
}

export const getRetailCategories=(admin=false)=>catalogRequest('categories'+(admin?'?admin=1':''),{admin});
export const saveRetailCategory=data=>catalogRequest('categories',{admin:true,data});
export const getRetailStatus=()=>catalogRequest('sync',{admin:true});
export const resolveRetailOperation=(id,choice)=>catalogRequest('sync/'+encodeURIComponent(id)+'/resolve',{
  admin:true,data:{choice,confirmed:true},
});
