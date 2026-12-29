import { describe, expect, it } from 'vitest';
import { easyToGuess } from '../../src/auth/common-passwords.js';
import { validatePasswordPolicy } from '../../src/auth/password.js';

// Issue #61: setup used to accept "password". A small local list, no request to anyone.
describe('passwords everybody tries first', () => {
  it.each(['password', 'Password', 'password1', 'Password123!', 'qwertyuiop', 'iloveyou', '12345678', '87654321', '1234567890', 'aaaaaaaa', '11111111', 'abcdefgh', 'letmein1', 'administrator', 'changeme', 'p@ssw0rd', 'harbor123', 'Harbor2026'])('refuses %s', (p) => {
    expect(easyToGuess(p)).toBe(true);
    expect(validatePasswordPolicy(p)).toMatch(/easy to guess/);
  });

  it('refuses the username itself, with or without digits', () => {
    expect(easyToGuess('mariposa', 'mariposa')).toBe(true);
    expect(easyToGuess('Mariposa99', 'mariposa')).toBe(true);
    expect(easyToGuess('mariposa', 'admin')).toBe(false);
  });

  it.each(['a-good-password-123', 'correct-horse-battery-staple', 'first-run-FIXTURE-password', 'e2e-fixture-password', 'casa azul 1984 pan', 'xK3!vv90q'])('accepts %s', (p) => {
    expect(easyToGuess(p)).toBe(false);
    expect(validatePasswordPolicy(p)).toBeNull();
  });

  it('still says first that a short password is short', () => {
    expect(validatePasswordPolicy('pass')).toMatch(/at least 8/);
  });
});
