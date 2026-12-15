export const API = `${import.meta.env.BASE_URL}api/bailian`;

export async function postGateway(route, payload, token, signal) {
  let response;
  try {
    response = await fetch(`${API}/${route}`, {
      method: "POST",
      credentials: "same-origin",
      redirect: "error",
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify(payload),
      signal,
    });
  } catch (error) {
    if (signal?.aborted) throw error;
    throw new Error("连接百炼网关失败，请检查当前访问地址后重试。", { cause: error });
  }

  const data = await response.json().catch(() => null);
  if (!response.ok || !data || data.error) {
    throw Object.assign(new Error(data?.error?.message || "百炼网关返回了无效响应。"), {
      code: data?.error?.code,
    });
  }
  return data;
}
