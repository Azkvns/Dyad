import { useState } from "react";
import { Link, useNavigate } from "react-router-dom";
import { ApiError, type Api } from "../api";
import { PasswordField } from "../components/ui";
import { errorText } from "../format";

export function RecoveryCodePanel({ code, title, next }: {
  code: string;
  title: string;
  next: "/login" | "/dialogs";
}) {
  const navigate = useNavigate();
  return (
    <main className="auth">
      <form className="auth-panel" aria-labelledby="recovery-code-heading" onSubmit={(event) => {
        event.preventDefault();
        navigate(next, { replace: true });
      }}>
        <h1 className="auth-mark">Dyad</h1>
        <h2 className="auth-heading" id="recovery-code-heading">{title}</h2>
        <p>Сохраните код в безопасном месте. Он показывается один раз и понадобится, если вы забудете пароль.</p>
        <label>Код восстановления<input readOnly value={code} spellCheck={false} autoComplete="off" /></label>
        <button type="submit">
          {next === "/login" ? "Перейти ко входу" : "Перейти к диалогам"}
        </button>
      </form>
    </main>
  );
}

export function RecoveryRoute({ api, rotate = false }: { api: Api; rotate?: boolean }) {
  const [username, setUsername] = useState("");
  const [code, setCode] = useState("");
  const [password, setPassword] = useState("");
  const [passwordConfirmation, setPasswordConfirmation] = useState("");
  const [issued, setIssued] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [pending, setPending] = useState(false);
  const navigate = useNavigate();

  if (issued) return (
    <RecoveryCodePanel
      code={issued}
      title={rotate ? "Новый код восстановления" : "Пароль изменён"}
      next={rotate ? "/dialogs" : "/login"}
    />
  );

  return (
    <main className="auth">
      <form className="auth-panel" noValidate onSubmit={(event) => {
        event.preventDefault();
        if (pending) return;
        setPending(true);
        setError(null);
        const request = rotate
          ? api.rotateRecoveryCode(password)
          : api.recover({ username, recoveryCode: code, password, passwordConfirmation });
        void request.then(({ recoveryCode }) => {
          setCode("");
          setPassword("");
          setPasswordConfirmation("");
          setIssued(recoveryCode);
        }, (reason: unknown) => {
          setPending(false);
          if (rotate && reason instanceof ApiError && reason.body.error === "unauthorized") {
            navigate("/login", { replace: true });
            return;
          }
          setError(reason instanceof ApiError ? errorText(reason.status, reason.body) : "Не получилось выполнить запрос");
        });
      }}>
        <h1 className="auth-mark">Dyad</h1>
        <h2 className="auth-heading">{rotate ? "Выпустить код восстановления" : "Восстановление доступа"}</h2>
        {rotate ? <p>Подтвердите текущий пароль. После выпуска прежний код перестанет действовать.</p> : (
          <>
            <label>Логин<input value={username} onChange={(event) => setUsername(event.target.value)} autoComplete="username" /></label>
            <label>Код восстановления<input type="password" value={code} onChange={(event) => setCode(event.target.value)} autoComplete="off" /></label>
          </>
        )}
        <PasswordField
          label={rotate ? "Текущий пароль" : "Новый пароль"}
          value={password}
          onChange={setPassword}
          autoComplete={rotate ? "current-password" : "new-password"}
        />
        {!rotate && <PasswordField label="Подтверждение нового пароля" value={passwordConfirmation}
          onChange={setPasswordConfirmation} autoComplete="new-password" />}
        {error && <p className="error" role="alert">{error}</p>}
        <button type="submit" disabled={pending}>{rotate ? "Выпустить код" : "Изменить пароль"}</button>
        {rotate ? <Link to="/dialogs">К диалогам</Link> : <Link to="/login">Вход</Link>}
      </form>
    </main>
  );
}
