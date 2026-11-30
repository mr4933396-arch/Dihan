import { createClient } from "https://esm.sh/@supabase/supabase-js@2";
import { SUPABASE_URL, SUPABASE_ANON_KEY } from "./config.js";

const supabase = createClient(SUPABASE_URL, SUPABASE_ANON_KEY, {
  auth: { persistSession: true, autoRefreshToken: true, detectSessionInUrl: true }
});

const menu = document.getElementById("customer-auth-menu");
const moreMenu = document.querySelector(".customer-more");

function renderCustomerAuth(session) {
  if (!menu) return;
  menu.replaceChildren();

  if (session?.user) {
    const logout = document.createElement("a");
    logout.href = "#";
    logout.id = "customer-logout";
    logout.textContent = "Logout / লগআউট";
    logout.addEventListener("click", async (event) => {
      event.preventDefault();
      logout.textContent = "Logging out…";
      logout.style.pointerEvents = "none";
      const { error } = await supabase.auth.signOut({ scope: "local" });
      if (error) {
        logout.textContent = "Logout failed — আবার চেষ্টা করো";
        logout.style.pointerEvents = "";
        return;
      }
      renderCustomerAuth(null);
      if (moreMenu) moreMenu.open = false;
    });
    menu.append(logout);
  } else {
    const login = document.createElement("a");
    login.href = "./login.html";
    login.textContent = "Login / লগইন";
    const register = document.createElement("a");
    register.href = "./register.html";
    register.textContent = "Register / রেজিস্ট্রেশন";
    menu.append(login, register);
  }
}

const { data: initial } = await supabase.auth.getSession();
renderCustomerAuth(initial.session);
supabase.auth.onAuthStateChange((_event, session) => renderCustomerAuth(session));
