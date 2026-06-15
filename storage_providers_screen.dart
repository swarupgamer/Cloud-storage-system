// lib/screens/storage_providers_screen.dart
//
// "Storage providers" screen - the missing piece from the Emergent build.
// Shows connected MEGA / Google Drive accounts with usage bars, and lets
// the user CONNECT new ones:
//   - MEGA: email + password form (verified via backend before saving)
//   - Google Drive: opens OAuth consent in browser, app receives result
//     via deep link (cloudnest://storage-connect?status=success)
//
// Drop into lib/screens/ and add a route + nav entry from the Profile
// screen ("Storage providers" list item -> push this screen).
//
// Matches the CloudNest Material 3 theme (sage green accent on cream).

import 'package:flutter/material.dart';
import 'package:dio/dio.dart';

// ---- Theme constants (from design_guidelines.json) ----
const Color kAccent = Color(0xFF6B8E5A);
const Color kSurface = Color(0xFFFCFCFB);
const Color kSurfaceSecondary = Color(0xFFF2F2F0);
const Color kOnSurface = Color(0xFF111111);
const Color kOnSurfaceSecondary = Color(0xFF333333);
const Color kError = Color(0xFFB3261E);

class StorageProvider {
  final String id;
  final String providerType; // 'mega' | 'google_drive'
  final String label;
  final String status; // 'connected' | 'disconnected' | 'reauth_required' | 'error'
  final int totalBytes;
  final int usedBytes;
  final String? accountEmail;

  StorageProvider({
    required this.id,
    required this.providerType,
    required this.label,
    required this.status,
    required this.totalBytes,
    required this.usedBytes,
    this.accountEmail,
  });

  factory StorageProvider.fromJson(Map<String, dynamic> json) {
    return StorageProvider(
      id: json['id'],
      providerType: json['provider_type'],
      label: json['label'],
      status: json['status'],
      totalBytes: json['total_bytes'] ?? 0,
      usedBytes: json['used_bytes'] ?? 0,
      accountEmail: json['mega_email'] ?? json['google_account_email'],
    );
  }

  double get usageFraction =>
      totalBytes == 0 ? 0 : (usedBytes / totalBytes).clamp(0, 1);
}

String formatBytes(int bytes) {
  if (bytes <= 0) return '0 B';
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  var value = bytes.toDouble();
  var i = 0;
  while (value >= 1024 && i < units.length - 1) {
    value /= 1024;
    i++;
  }
  return '${value.toStringAsFixed(value < 10 && i > 0 ? 1 : 0)} ${units[i]}';
}

class StorageProvidersScreen extends StatefulWidget {
  final Dio dio; // pre-configured Dio with baseUrl + auth interceptor

  const StorageProvidersScreen({super.key, required this.dio});

  @override
  State<StorageProvidersScreen> createState() => _StorageProvidersScreenState();
}

class _StorageProvidersScreenState extends State<StorageProvidersScreen> {
  List<StorageProvider> _providers = [];
  bool _loading = true;
  String? _error;

  @override
  void initState() {
    super.initState();
    _load();
  }

  Future<void> _load() async {
    setState(() {
      _loading = true;
      _error = null;
    });
    try {
      final res = await widget.dio.get('/api/storage/providers');
      setState(() {
        _providers = (res.data as List)
            .map((j) => StorageProvider.fromJson(j))
            .toList();
        _loading = false;
      });
    } catch (e) {
      setState(() {
        _error = 'Could not load storage providers.';
        _loading = false;
      });
    }
  }

  int get _totalUsed => _providers.fold(0, (sum, p) => sum + p.usedBytes);
  int get _totalCapacity => _providers.fold(0, (sum, p) => sum + p.totalBytes);

  @override
  Widget build(BuildContext context) {
    return Scaffold(
      backgroundColor: kSurface,
      appBar: AppBar(
        backgroundColor: kSurface,
        elevation: 0,
        title: const Text('Storage providers',
            style: TextStyle(color: kOnSurface, fontWeight: FontWeight.bold)),
        iconTheme: const IconThemeData(color: kOnSurface),
      ),
      body: RefreshIndicator(
        onRefresh: _load,
        color: kAccent,
        child: _loading
            ? const Center(child: CircularProgressIndicator(color: kAccent))
            : ListView(
                padding: const EdgeInsets.all(16),
                children: [
                  if (_error != null)
                    Padding(
                      padding: const EdgeInsets.only(bottom: 12),
                      child: Text(_error!, style: const TextStyle(color: kError)),
                    ),
                  _CombinedSummaryCard(used: _totalUsed, total: _totalCapacity),
                  const SizedBox(height: 20),
                  const Text('Connected accounts',
                      style: TextStyle(fontWeight: FontWeight.bold, fontSize: 15)),
                  const SizedBox(height: 8),
                  if (_providers.isEmpty)
                    const Padding(
                      padding: EdgeInsets.symmetric(vertical: 24),
                      child: Text(
                        'No storage accounts connected yet. Add one below to start storing files.',
                        style: TextStyle(color: kOnSurfaceSecondary),
                      ),
                    ),
                  ..._providers.map((p) => _ProviderCard(
                        provider: p,
                        onReconnect: () => _showMegaReconnectDialog(p),
                        onDisconnect: () => _disconnect(p),
                        onSync: () => _sync(p),
                      )),
                  const SizedBox(height: 20),
                  const Text('Add a storage account',
                      style: TextStyle(fontWeight: FontWeight.bold, fontSize: 15)),
                  const SizedBox(height: 8),
                  _AddProviderTile(
                    icon: Icons.cloud_outlined,
                    title: 'Connect MEGA account',
                    subtitle: 'Sign in with email and password',
                    onTap: () => _showMegaConnectDialog(),
                  ),
                  const SizedBox(height: 8),
                  _AddProviderTile(
                    icon: Icons.add_to_drive_outlined,
                    title: 'Connect Google Drive',
                    subtitle: 'Sign in with your Google account',
                    onTap: () => _connectGoogleDrive(),
                  ),
                  const SizedBox(height: 24),
                  Padding(
                    padding: const EdgeInsets.symmetric(horizontal: 4),
                    child: Text(
                      'Every connected account adds its free storage to the group '
                      'pool. Files are spread across accounts automatically - '
                      'nobody needs to know which one holds what.',
                      style: TextStyle(
                          color: kOnSurfaceSecondary.withOpacity(0.8), fontSize: 12, height: 1.4),
                    ),
                  ),
                ],
              ),
      ),
    );
  }

  // ---------------- MEGA connect dialog ----------------
  Future<void> _showMegaConnectDialog() async {
    final emailCtrl = TextEditingController();
    final passCtrl = TextEditingController();
    bool obscure = true;
    bool loading = false;
    String? error;

    await showDialog(
      context: context,
      builder: (ctx) => StatefulBuilder(
        builder: (ctx, setStateDialog) => AlertDialog(
          backgroundColor: kSurface,
          title: const Text('Connect MEGA account'),
          content: Column(
            mainAxisSize: MainAxisSize.min,
            children: [
              const Text(
                'Enter the email and password of a MEGA account. '
                'CloudNest will store your group\'s files inside a '
                '"CloudNest" folder in this account.',
                style: TextStyle(fontSize: 13, color: kOnSurfaceSecondary),
              ),
              const SizedBox(height: 16),
              TextField(
                controller: emailCtrl,
                keyboardType: TextInputType.emailAddress,
                decoration: const InputDecoration(
                  labelText: 'Email',
                  prefixIcon: Icon(Icons.email_outlined),
                  filled: true,
                  fillColor: kSurfaceSecondary,
                  border: OutlineInputBorder(borderSide: BorderSide.none),
                ),
              ),
              const SizedBox(height: 12),
              TextField(
                controller: passCtrl,
                obscureText: obscure,
                decoration: InputDecoration(
                  labelText: 'Password',
                  prefixIcon: const Icon(Icons.lock_outline),
                  suffixIcon: IconButton(
                    icon: Icon(obscure ? Icons.visibility_off : Icons.visibility),
                    onPressed: () => setStateDialog(() => obscure = !obscure),
                  ),
                  filled: true,
                  fillColor: kSurfaceSecondary,
                  border: const OutlineInputBorder(borderSide: BorderSide.none),
                ),
              ),
              if (error != null) ...[
                const SizedBox(height: 10),
                Text(error!, style: const TextStyle(color: kError, fontSize: 13)),
              ],
            ],
          ),
          actions: [
            TextButton(
              onPressed: loading ? null : () => Navigator.pop(ctx),
              child: const Text('Cancel', style: TextStyle(color: kOnSurfaceSecondary)),
            ),
            ElevatedButton(
              style: ElevatedButton.styleFrom(
                backgroundColor: kAccent,
                foregroundColor: Colors.white,
              ),
              onPressed: loading
                  ? null
                  : () async {
                      if (emailCtrl.text.trim().isEmpty || passCtrl.text.isEmpty) {
                        setStateDialog(() => error = 'Enter both email and password.');
                        return;
                      }
                      setStateDialog(() {
                        loading = true;
                        error = null;
                      });
                      try {
                        await widget.dio.post('/api/storage/mega/connect', data: {
                          'email': emailCtrl.text.trim(),
                          'password': passCtrl.text,
                          'label': 'MEGA (${emailCtrl.text.trim()})',
                        });
                        Navigator.pop(ctx);
                        ScaffoldMessenger.of(context).showSnackBar(
                          const SnackBar(content: Text('MEGA account connected.')),
                        );
                        _load();
                      } on DioException catch (e) {
                        setStateDialog(() {
                          loading = false;
                          error = e.response?.data?['error'] ??
                              'Connection failed. Check your credentials.';
                        });
                      }
                    },
              child: loading
                  ? const SizedBox(
                      width: 18,
                      height: 18,
                      child: CircularProgressIndicator(strokeWidth: 2, color: Colors.white),
                    )
                  : const Text('Connect'),
            ),
          ],
        ),
      ),
    );
  }

  // ---------------- MEGA reconnect (password changed / session expired) ----------------
  Future<void> _showMegaReconnectDialog(StorageProvider p) async {
    final passCtrl = TextEditingController();
    bool loading = false;
    String? error;

    await showDialog(
      context: context,
      builder: (ctx) => StatefulBuilder(
        builder: (ctx, setStateDialog) => AlertDialog(
          backgroundColor: kSurface,
          title: Text('Reconnect ${p.label}'),
          content: Column(
            mainAxisSize: MainAxisSize.min,
            children: [
              Text(
                'MEGA needs you to sign in again for ${p.accountEmail ?? 'this account'}.',
                style: const TextStyle(fontSize: 13, color: kOnSurfaceSecondary),
              ),
              const SizedBox(height: 12),
              TextField(
                controller: passCtrl,
                obscureText: true,
                decoration: const InputDecoration(
                  labelText: 'Password',
                  prefixIcon: Icon(Icons.lock_outline),
                  filled: true,
                  fillColor: kSurfaceSecondary,
                  border: OutlineInputBorder(borderSide: BorderSide.none),
                ),
              ),
              if (error != null) ...[
                const SizedBox(height: 10),
                Text(error!, style: const TextStyle(color: kError, fontSize: 13)),
              ],
            ],
          ),
          actions: [
            TextButton(
              onPressed: loading ? null : () => Navigator.pop(ctx),
              child: const Text('Cancel'),
            ),
            ElevatedButton(
              style: ElevatedButton.styleFrom(backgroundColor: kAccent, foregroundColor: Colors.white),
              onPressed: loading
                  ? null
                  : () async {
                      setStateDialog(() { loading = true; error = null; });
                      try {
                        await widget.dio.post('/api/storage/mega/${p.id}/reconnect', data: {
                          'password': passCtrl.text,
                        });
                        Navigator.pop(ctx);
                        _load();
                      } on DioException catch (e) {
                        setStateDialog(() {
                          loading = false;
                          error = e.response?.data?['error'] ?? 'Reconnect failed.';
                        });
                      }
                    },
              child: const Text('Reconnect'),
            ),
          ],
        ),
      ),
    );
  }

  // ---------------- Google Drive OAuth ----------------
  Future<void> _connectGoogleDrive() async {
    try {
      final res = await widget.dio.get('/api/storage/google/connect');
      final authUrl = res.data['authUrl'] as String;

      // Open in an in-app browser (url_launcher) or WebView.
      // After consent, the backend redirects to:
      //   cloudnest://storage-connect?status=success&provider=google_drive
      // Your app's deep-link handler (e.g. in main.dart / GoRouter
      // redirect) should catch that and call _load() again, plus show
      // a confirmation SnackBar.
      //
      // Example with url_launcher:
      //   await launchUrl(Uri.parse(authUrl), mode: LaunchMode.externalApplication);
      ScaffoldMessenger.of(context).showSnackBar(
        SnackBar(content: Text('Opening Google sign-in... ($authUrl)')),
      );
      // launchUrl(Uri.parse(authUrl), mode: LaunchMode.externalApplication);
    } catch (e) {
      ScaffoldMessenger.of(context).showSnackBar(
        const SnackBar(content: Text('Could not start Google Drive connection.')),
      );
    }
  }

  Future<void> _disconnect(StorageProvider p) async {
    final confirm = await showDialog<bool>(
      context: context,
      builder: (ctx) => AlertDialog(
        backgroundColor: kSurface,
        title: Text('Disconnect ${p.label}?'),
        content: const Text(
          'Files already stored on this account will stay there but '
          'become inaccessible from CloudNest unless you reconnect it. '
          'You can\'t disconnect an account that still holds files.',
        ),
        actions: [
          TextButton(onPressed: () => Navigator.pop(ctx, false), child: const Text('Cancel')),
          TextButton(
            onPressed: () => Navigator.pop(ctx, true),
            child: const Text('Disconnect', style: TextStyle(color: kError)),
          ),
        ],
      ),
    );
    if (confirm != true) return;

    try {
      await widget.dio.delete('/api/storage/providers/${p.id}');
      _load();
    } on DioException catch (e) {
      ScaffoldMessenger.of(context).showSnackBar(
        SnackBar(content: Text(e.response?.data?['error'] ?? 'Could not disconnect.')),
      );
    }
  }

  Future<void> _sync(StorageProvider p) async {
    try {
      await widget.dio.post('/api/storage/providers/${p.id}/sync');
      _load();
    } on DioException catch (e) {
      if (e.response?.data?['status'] == 'reauth_required') {
        _showMegaReconnectDialog(p);
      }
    }
  }
}

// ---------------- Widgets ----------------

class _CombinedSummaryCard extends StatelessWidget {
  final int used;
  final int total;
  const _CombinedSummaryCard({required this.used, required this.total});

  @override
  Widget build(BuildContext context) {
    final pct = total == 0 ? 0.0 : used / total;
    return Container(
      padding: const EdgeInsets.all(20),
      decoration: BoxDecoration(
        color: kAccent,
        borderRadius: BorderRadius.circular(20),
      ),
      child: Row(
        children: [
          Expanded(
            child: Column(
              crossAxisAlignment: CrossAxisAlignment.start,
              children: [
                const Text('Total storage used',
                    style: TextStyle(color: Colors.white70, fontSize: 13)),
                const SizedBox(height: 4),
                Text(formatBytes(used),
                    style: const TextStyle(
                        color: Colors.white, fontSize: 28, fontWeight: FontWeight.bold)),
                Text('of ${formatBytes(total)} across providers',
                    style: const TextStyle(color: Colors.white70, fontSize: 13)),
                const SizedBox(height: 10),
                ClipRRect(
                  borderRadius: BorderRadius.circular(4),
                  child: LinearProgressIndicator(
                    value: pct,
                    minHeight: 6,
                    backgroundColor: Colors.white24,
                    valueColor: const AlwaysStoppedAnimation(Colors.white),
                  ),
                ),
              ],
            ),
          ),
          const SizedBox(width: 16),
          SizedBox(
            width: 64,
            height: 64,
            child: Stack(
              alignment: Alignment.center,
              children: [
                CircularProgressIndicator(
                  value: pct,
                  strokeWidth: 5,
                  backgroundColor: Colors.white24,
                  valueColor: const AlwaysStoppedAnimation(Colors.white),
                ),
                Text('${(pct * 100).round()}%',
                    style: const TextStyle(color: Colors.white, fontWeight: FontWeight.bold)),
              ],
            ),
          ),
        ],
      ),
    );
  }
}

class _ProviderCard extends StatelessWidget {
  final StorageProvider provider;
  final VoidCallback onReconnect;
  final VoidCallback onDisconnect;
  final VoidCallback onSync;

  const _ProviderCard({
    required this.provider,
    required this.onReconnect,
    required this.onDisconnect,
    required this.onSync,
  });

  @override
  Widget build(BuildContext context) {
    final isMega = provider.providerType == 'mega';
    final needsReauth = provider.status == 'reauth_required';

    return Container(
      margin: const EdgeInsets.only(bottom: 10),
      padding: const EdgeInsets.all(14),
      decoration: BoxDecoration(
        color: kSurfaceSecondary,
        borderRadius: BorderRadius.circular(16),
      ),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: [
          Row(
            children: [
              Container(
                width: 40,
                height: 40,
                decoration: BoxDecoration(
                  color: kAccent.withOpacity(0.12),
                  borderRadius: BorderRadius.circular(10),
                ),
                child: Icon(
                  isMega ? Icons.cloud_outlined : Icons.add_to_drive_outlined,
                  color: kAccent,
                ),
              ),
              const SizedBox(width: 12),
              Expanded(
                child: Column(
                  crossAxisAlignment: CrossAxisAlignment.start,
                  children: [
                    Text(isMega ? 'MEGA' : 'Google Drive',
                        style: const TextStyle(fontWeight: FontWeight.bold)),
                    Text(provider.accountEmail ?? '',
                        style: const TextStyle(fontSize: 12, color: kOnSurfaceSecondary)),
                  ],
                ),
              ),
              PopupMenuButton<String>(
                icon: const Icon(Icons.more_vert, size: 20),
                onSelected: (v) {
                  if (v == 'sync') onSync();
                  if (v == 'disconnect') onDisconnect();
                },
                itemBuilder: (ctx) => [
                  const PopupMenuItem(value: 'sync', child: Text('Refresh usage')),
                  const PopupMenuItem(value: 'disconnect', child: Text('Disconnect')),
                ],
              ),
            ],
          ),
          const SizedBox(height: 10),
          if (needsReauth)
            Container(
              padding: const EdgeInsets.symmetric(horizontal: 10, vertical: 8),
              decoration: BoxDecoration(
                color: kError.withOpacity(0.08),
                borderRadius: BorderRadius.circular(10),
              ),
              child: Row(
                children: [
                  const Icon(Icons.warning_amber_rounded, color: kError, size: 18),
                  const SizedBox(width: 8),
                  const Expanded(
                    child: Text('Sign-in expired - reconnect to keep using this account.',
                        style: TextStyle(color: kError, fontSize: 12)),
                  ),
                  TextButton(onPressed: onReconnect, child: const Text('Reconnect')),
                ],
              ),
            )
          else ...[
            ClipRRect(
              borderRadius: BorderRadius.circular(4),
              child: LinearProgressIndicator(
                value: provider.usageFraction,
                minHeight: 6,
                backgroundColor: Colors.black12,
                valueColor: AlwaysStoppedAnimation(
                  provider.usageFraction > 0.9 ? kError : kAccent,
                ),
              ),
            ),
            const SizedBox(height: 6),
            Text(
              '${formatBytes(provider.usedBytes)} of ${formatBytes(provider.totalBytes)}',
              style: const TextStyle(fontSize: 12, color: kOnSurfaceSecondary),
            ),
          ],
        ],
      ),
    );
  }
}

class _AddProviderTile extends StatelessWidget {
  final IconData icon;
  final String title;
  final String subtitle;
  final VoidCallback onTap;

  const _AddProviderTile({
    required this.icon,
    required this.title,
    required this.subtitle,
    required this.onTap,
  });

  @override
  Widget build(BuildContext context) {
    return Material(
      color: kSurfaceSecondary,
      borderRadius: BorderRadius.circular(16),
      child: InkWell(
        borderRadius: BorderRadius.circular(16),
        onTap: onTap,
        child: Padding(
          padding: const EdgeInsets.all(14),
          child: Row(
            children: [
              Container(
                width: 40,
                height: 40,
                alignment: Alignment.center,
                decoration: BoxDecoration(
                  color: kAccent.withOpacity(0.12),
                  borderRadius: BorderRadius.circular(10),
                ),
                child: Icon(icon, color: kAccent),
              ),
              const SizedBox(width: 12),
              Expanded(
                child: Column(
                  crossAxisAlignment: CrossAxisAlignment.start,
                  children: [
                    Text(title, style: const TextStyle(fontWeight: FontWeight.bold)),
                    Text(subtitle, style: const TextStyle(fontSize: 12, color: kOnSurfaceSecondary)),
                  ],
                ),
              ),
              const Icon(Icons.chevron_right, color: kOnSurfaceSecondary),
            ],
          ),
        ),
      ),
    );
  }
}
